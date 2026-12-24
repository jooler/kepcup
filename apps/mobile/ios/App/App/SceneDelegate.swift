import UIKit
import WebKit
import Capacitor
import ObjectiveC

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
    private var keyboardOverlap: CGFloat = 0
    private var appliedKeyboardVisible = false

    override func viewDidLoad() {
        super.viewDidLoad()
        hideWebKitFormAccessoryBar()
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
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        applyKeyboardFrame()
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
