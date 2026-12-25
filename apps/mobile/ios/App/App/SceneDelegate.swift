import UIKit
import WebKit
import Capacitor
import ObjectiveC
import UserNotifications

/// WKUserContentController 会强持有脚本消息处理器；用弱引用代理避免与控制器循环持有。
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var owner: ShellViewController?

    init(owner: ShellViewController) {
        self.owner = owner
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        owner?.handleThemeScriptMessage(message)
    }
}

/// 推送脚本消息处理器（弱引用，避免 WKUserContentController 强持有）：把
/// `window.webkit.messageHandlers.kepcupPush` 的消息转给 NativePushManager。
private final class WeakPushScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var owner: NativePushManager?

    init(owner: NativePushManager) {
        self.owner = owner
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        owner?.handleScriptMessage(message)
    }
}

/**
 远程推送原生桥（iOS APNs；D96 远程遥控授权请求系统通知，官方中转）：

 - 在 WKWebView 的所有页面（含远端 web 客户端）注入 `window.__kepcupPushBridge`：
   `getState()` / `subscribe(fn)` / `requestPermission()`，网页侧拿到 APNs device
   token 后经配对密文 RPC 上报 anchor（`remote.registerPushToken`）；
 - 收到网页的 `requestPermission` 消息时申请通知权限并注册远程通知；拿到 device
   token（AppDelegate 转发）后通过 `window.__kepcupPushDeliver(token, environment)`
   投给当前页面；页面每次加载会发 `ready` 消息，原生把已知 token 重投一次；
 - 环境（sandbox / production）由构建配置决定：优先读嵌入描述文件的
   `aps-environment`，没有时按 DEBUG 编译条件兜底；
 - 前台收到通知也按 banner + sound 展示（`UNUserNotificationCenterDelegate`）。

 推送正文只用通用文案（由中转兜底），不携带审批 / 对话内容。
 */
final class NativePushManager: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NativePushManager()
    private static let messageName = "kepcupPush"
    private var token: String?
    private weak var webView: WKWebView?
    private var handler: WeakPushScriptMessageHandler?

    private override init() {
        super.init()
    }

    /** APNs 环境：sandbox = api.sandbox.push.apple.com，production = api.push.apple.com。 */
    private var environment: String {
        if let fromProfile = Self.provisioningEnvironment() {
            return fromProfile
        }
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    /** 读取 embedded.mobileprovision 的 aps-environment（development → sandbox）。 */
    private static func provisioningEnvironment() -> String? {
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url),
              let text = String(data: data, encoding: .isoLatin1),
              let keyRange = text.range(of: "<key>aps-environment</key>") else {
            return nil
        }
        let tail = text[keyRange.upperBound...].prefix(240)
        if tail.contains("<string>production</string>") {
            return "production"
        }
        if tail.contains("<string>development</string>") {
            return "sandbox"
        }
        return nil
    }

    /** 装配到壳的 WKWebView：注册消息桥 + 注入页面脚本 + 挂通知中心代理。 */
    func install(into webView: WKWebView) {
        self.webView = webView
        let controller = webView.configuration.userContentController
        let handler = WeakPushScriptMessageHandler(owner: self)
        controller.add(handler, name: Self.messageName)
        self.handler = handler
        controller.addUserScript(
            WKUserScript(
                source: Self.bridgeSource(),
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
        UNUserNotificationCenter.current().delegate = self
        deliverCurrentToken()
    }

    /** 页面脚本消息：`ready`（页面加载完成，重投 token）/ `requestPermission`。 */
    func handleScriptMessage(_ message: WKScriptMessage) {
        guard message.name == Self.messageName,
              let body = message.body as? [String: Any],
              let type = body["type"] as? String else {
            return
        }
        switch type {
        case "ready":
            deliverCurrentToken()
        case "requestPermission":
            requestPermissionAndRegister()
        default:
            break
        }
    }

    /** 请求通知权限；已授权（含临时授权）则直接注册远程通知。 */
    func requestPermissionAndRegister() {
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { [weak self] settings in
            switch settings.authorizationStatus {
            case .notDetermined:
                center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
                    guard granted else { return }
                    self?.registerOnMain()
                }
            case .authorized, .provisional, .ephemeral:
                self?.registerOnMain()
            default:
                break
            }
        }
    }

    private func registerOnMain() {
        DispatchQueue.main.async {
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    /** AppDelegate 回调：APNs 下发 device token（Data → 十六进制串）后存起并投给页面。 */
    func didRegister(deviceToken: Data) {
        token = deviceToken.map { String(format: "%02x", $0) }.joined()
        deliverCurrentToken()
    }

    func didFailToRegister(error: Error) {
        // 只记日志：无推送时 App 其它功能不受影响。
        NSLog("KepCup push: remote notification registration failed: %@", error.localizedDescription)
    }

    /** 把当前 token（若有）投给当前页面；页面未加载完时 evaluate 无副作用。 */
    private func deliverCurrentToken() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let token = self.token, let webView = self.webView else { return }
            let script = "window.__kepcupPushDeliver && window.__kepcupPushDeliver(\(Self.jsString(token)), \(Self.jsString(self.environment)));"
            webView.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    private static func jsString(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let encoded = String(data: data, encoding: .utf8),
              encoded.count >= 2 else {
            return "\"\""
        }
        // JSONSerialization 的数组编码：["value"] → 去掉首尾方括号即 JS 字符串字面量。
        return String(encoded.dropFirst().dropLast())
    }

    // MARK: - UNUserNotificationCenterDelegate

    /// 前台收到通知也按 banner + sound 展示（默认前台只入通知中心、不弹）。
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    /// 点击通知：系统把 App 带到前台即可（深链到具体审批非必须）。
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        completionHandler()
    }

    /** 注入网页侧的 `window.__kepcupPushBridge` 与原生回调入口 `__kepcupPushDeliver`。 */
    private static func bridgeSource() -> String {
        let name = messageName
        return """
        (function () {
          if (window.__kepcupPushBridge) return;
          var state = { token: null, environment: null };
          var listeners = [];
          function post(payload) {
            try {
              var handlers = window.webkit && window.webkit.messageHandlers;
              var bridge = handlers && handlers.\(name);
              if (bridge) bridge.postMessage(payload);
            } catch (e) {}
          }
          function emit() {
            var snapshot = { token: state.token, environment: state.environment };
            listeners.slice().forEach(function (fn) {
              try { fn(snapshot); } catch (e) {}
            });
          }
          window.__kepcupPushBridge = {
            getState: function () {
              return { token: state.token, environment: state.environment };
            },
            subscribe: function (fn) {
              if (typeof fn !== 'function') return function () {};
              listeners.push(fn);
              return function () {
                var index = listeners.indexOf(fn);
                if (index >= 0) listeners.splice(index, 1);
              };
            },
            requestPermission: function () { post({ type: 'requestPermission' }); }
          };
          window.__kepcupPushDeliver = function (token, environment) {
            var nextToken = typeof token === 'string' && token.length > 0 ? token : null;
            var nextEnv = (environment === 'production' || environment === 'sandbox') ? environment : null;
            if (state.token === nextToken && state.environment === nextEnv) return;
            state.token = nextToken;
            state.environment = nextEnv;
            emit();
          };
          // 页面每次加载（本地首页 / 远端 web 客户端）都向原生要一次当前 token。
          post({ type: 'ready' });
        })();
        """
    }
}

/**
 * 原生壳控制器（D122）：在标准 CAPBridgeViewController 之上补两件移动端体验：
 *
 * 1. WKWebView 表单辅助栏（键盘上方的 ^ v ✓ / 上一项下一项工具条）由 WebKit 的
 *    WKContentView 提供，网页层无 CSS/JS 开关。把它的 inputAccessoryView 改成
 *    返回 nil（与 @capacitor/keyboard 的 accessoryBarVisible=false 同一做法），
 *    键盘上方不再多出一条 44pt 的工具栏占位。
 * 2. 键盘避让：按键盘与窗口的重叠高度收缩 WebView 的 frame（等同 Capacitor
 *    Keyboard resize=native），让页面的底部输入坞真实贴到键盘上方，而不是靠
 *    WebKit 把输入框滚进视口、在布局底部留下一大截空白。弹出 / 收起 / 旋转
 *    分屏都会按当前窗口高度重算；同时给页面打 kepcup-keyboard-visible 类，
 *    让壳内样式把底部安全区让位归零（键盘自身已覆盖 Home 指示条区域）。
 *    iPad 浮动 / 分离键盘不占满宽度时不收缩页面，避免无谓挤压。
 */
final class ShellViewController: CAPBridgeViewController {
    private static let themeMessageName = "kepcupTheme"
    private var keyboardOverlap: CGFloat = 0
    private var appliedKeyboardVisible = false
    private var themeMessageHandler: WeakScriptMessageHandler?

    override func viewDidLoad() {
        super.viewDidLoad()
        hideWebKitFormAccessoryBar()
        installThemeBridge()
        if let webView = webView {
            NativePushManager.shared.install(into: webView)
        }
        disableScrollEdgeEffects()
        let center = NotificationCenter.default
        center.addObserver(
            self,
            selector: #selector(keyboardFrameWillChange(_:)),
            name: UIResponder.keyboardWillChangeFrameNotification,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(keyboardWillHide(_:)),
            name: UIResponder.keyboardWillHideNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: Self.themeMessageName)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        disableScrollEdgeEffects()
        applyKeyboardFrame()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        // 兜底：首次文档若在脚本挂上前就已完成解析（如本地首页），补装一次；
        // 脚本自身幂等，重复执行不会重复监听。
        evaluateThemeBridge()
    }

    // MARK: - 主题桥（让原生外观跟随网页端主题偏好，而非只看系统外观）

    /**
     安装网页 → 原生主题消息桥：网页端 <html> 带 kepcup-web 类时，按
     data-kepcup-theme 上报「主题偏好」（light / dark / system）；原生首页（无该
     类）上报 system，让壳恢复跟随系统。用户切换主题或 hydration 设置属性时由
     MutationObserver 补报。

     必须上报偏好而不是解析后的实际主题：原生按偏好设置
     overrideUserInterfaceStyle，若「跟随系统」也按实际主题硬覆写，会反过来把
     网页的 prefers-color-scheme 钉成旧主题，切回跟随系统后无法恢复。
     */
    private func installThemeBridge() {
        guard let webView = webView else { return }
        let controller = webView.configuration.userContentController
        let handler = WeakScriptMessageHandler(owner: self)
        controller.add(handler, name: Self.themeMessageName)
        themeMessageHandler = handler
        controller.addUserScript(
            WKUserScript(
                source: themeBridgeSource(),
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
    }

    private func evaluateThemeBridge() {
        webView?.evaluateJavaScript(themeBridgeSource(), completionHandler: nil)
    }

    private func themeBridgeSource() -> String {
        let name = Self.themeMessageName
        return """
        (function () {
          if (window.__kepcupThemeBridgeInstalled) return;
          function start() {
            var root = document.documentElement;
            if (!root) return;
            var handlers = window.webkit && window.webkit.messageHandlers;
            var bridge = handlers && handlers.\(name);
            if (!bridge) return;
            window.__kepcupThemeBridgeInstalled = true;
            var last = null;
            function report() {
              var inWebClient = root.classList.contains('kepcup-web');
              var pref = root.getAttribute('data-kepcup-theme');
              var theme = inWebClient && (pref === 'light' || pref === 'dark' || pref === 'system')
                ? pref
                : 'system';
              if (theme === last) return;
              last = theme;
              bridge.postMessage(theme);
            }
            report();
            new MutationObserver(report).observe(root, {
              attributes: true,
              attributeFilter: ['class', 'data-kepcup-theme']
            });
            document.addEventListener('DOMContentLoaded', report);
            window.addEventListener('pageshow', report);
          }
          if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', start, { once: true });
          } else {
            start();
          }
        })();
        """
    }

    fileprivate func handleThemeScriptMessage(_ message: WKScriptMessage) {
        guard message.name == Self.themeMessageName, let theme = message.body as? String else {
            return
        }
        if Thread.isMainThread {
            applyWebTheme(theme)
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.applyWebTheme(theme)
            }
        }
    }

    /**
     按网页端的主题偏好设置原生外观：light / dark 强制对应外观，使状态栏文字、
     键盘与系统背景色与网页一致；system 交还系统（override 复位），让
     prefers-color-scheme 重新反映真实系统外观。显式设置状态栏样式兜底
     （CAPBridgeViewController 的 .default 依赖 trait）。
     */
    private func applyWebTheme(_ theme: String) {
        let interfaceStyle: UIUserInterfaceStyle
        let statusStyle: UIStatusBarStyle
        switch theme {
        case "dark":
            interfaceStyle = .dark
            statusStyle = .lightContent
        case "light":
            interfaceStyle = .light
            statusStyle = .darkContent
        default:
            interfaceStyle = .unspecified
            statusStyle = .default
        }
        if overrideUserInterfaceStyle != interfaceStyle {
            overrideUserInterfaceStyle = interfaceStyle
        }
        if statusBarStyle != statusStyle {
            setStatusBarStyle(statusStyle)
        }
    }

    /**
     iOS 26 起 WKWebView 的滚动视图会在屏幕上下边缘叠加系统滚动边缘效果
     （UIScrollEdgeEffect，亮 / 暗外观下呈暗色或浅色渐变）；本壳页面自己铺满
     安全区背景且整页有各自的滚动容器，不需要系统边缘遮罩，隐藏之避免顶部
     出现额外渐变层。
     */
    private func disableScrollEdgeEffects() {
        guard #available(iOS 26.0, *) else { return }
        guard let scrollView = webView?.scrollView else { return }
        scrollView.topEdgeEffect.isHidden = true
        scrollView.bottomEdgeEffect.isHidden = true
        scrollView.leftEdgeEffect.isHidden = true
        scrollView.rightEdgeEffect.isHidden = true
    }

    @objc private func keyboardFrameWillChange(_ notification: Notification) {
        guard let window = view.window else { return }
        let info = notification.userInfo ?? [:]
        let endFrame = (info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue ?? .zero
        let keyboardFrame = window.convert(endFrame, from: nil)
        // 浮动 / 分离键盘（iPad）宽度明显小于窗口：不收缩页面，由 WebKit 自行滚动。
        let docked = keyboardFrame.width >= window.bounds.width * 0.8
        let overlap = docked ? max(0, window.bounds.maxY - keyboardFrame.minY) : 0
        let visible = overlap > 0
        let duration = (info[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0.25
        let curveRaw = (info[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt) ?? UInt(UIView.AnimationCurve.easeInOut.rawValue)
        let options = UIView.AnimationOptions(rawValue: curveRaw << 16)
        updateKeyboardState(overlap: overlap, visible: visible, animationDuration: duration, options: options)
    }

    @objc private func keyboardWillHide(_ notification: Notification) {
        let info = notification.userInfo ?? [:]
        let duration = (info[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0.25
        let curveRaw = (info[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt) ?? UInt(UIView.AnimationCurve.easeInOut.rawValue)
        let options = UIView.AnimationOptions(rawValue: curveRaw << 16)
        updateKeyboardState(overlap: 0, visible: false, animationDuration: duration, options: options)
    }

    private func updateKeyboardState(
        overlap: CGFloat,
        visible: Bool,
        animationDuration: Double,
        options: UIView.AnimationOptions
    ) {
        let visibilityChanged = visible != appliedKeyboardVisible
        let changed = overlap != keyboardOverlap || visibilityChanged
        keyboardOverlap = overlap
        setKeyboardClassVisible(visible)
        guard changed else { return }
        UIView.animate(
            withDuration: max(animationDuration, 0.01),
            delay: 0,
            options: [options, .beginFromCurrentState],
            animations: { self.applyKeyboardFrame() }
        )
    }

    private func setKeyboardClassVisible(_ visible: Bool) {
        if appliedKeyboardVisible == visible { return }
        appliedKeyboardVisible = visible
        let script = "document.documentElement.classList.\(visible ? "add" : "remove")('kepcup-keyboard-visible');"
        webView?.evaluateJavaScript(script, completionHandler: nil)
    }

    private func applyKeyboardFrame() {
        guard let window = view.window else { return }
        let bounds = window.bounds
        let height = max(0, bounds.height - keyboardOverlap)
        let target = CGRect(x: 0, y: 0, width: bounds.width, height: height)
        guard view.frame != target else { return }
        view.frame = target
        if let webView = webView, webView !== view {
            webView.frame = view.bounds
        }
    }

    /**
     * WKContentView 的 inputAccessoryView 返回 nil：去掉 WebKit 自带的键盘上方
     * 表单导航条（^ v ✓）。只替换方法实现一次；页面切到外部站点同样生效。
     */
    private func hideWebKitFormAccessoryBar() {
        guard let cls = NSClassFromString("WKContentView"),
              let method = class_getInstanceMethod(cls, NSSelectorFromString("inputAccessoryView")) else {
            return
        }
        let block: @convention(block) (AnyObject) -> UIView? = { _ in nil }
        let imp = imp_implementationWithBlock(block)
        method_setImplementation(method, imp)
    }
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = ShellViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
