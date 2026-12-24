import UIKit
import WebKit
import Capacitor
import ObjectiveC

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
