package app.kepcup.desktop;

import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // D122 Android 返回键：应用内先在 WebView 历史里后退（页内层由 popstate
        // 关闭，再退到原生首页）；已经在首页（无历史可退，或由 web 端断开时用
        // location.replace 换回了首页）时退出应用，而不是把返回键吞掉什么都不发生
        // 或把被替换后的重复首页条目再回退一次。
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null && !isHomeUrl(webView) && webView.canGoBack()) {
                    webView.goBack();
                    return;
                }
                finish();
            }
        });
    }

    /** 当前 WebView 是否停在打包的本地首页（Capacitor 本地源根路径，可能带 startPath）。 */
    private boolean isHomeUrl(WebView webView) {
        String url = webView.getUrl();
        if (url == null) return true;
        String appUrl = getBridge() != null ? getBridge().getAppUrl() : null;
        if (appUrl == null) return false;
        String normalized = appUrl.endsWith("/") ? appUrl : appUrl + "/";
        return url.equals(normalized) || url.equals(normalized + "index.html");
    }
}
