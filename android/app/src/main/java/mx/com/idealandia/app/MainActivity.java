package mx.com.idealandia.app;

import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;
import mx.com.idealandia.app.gateway.GatewaySmsPlugin;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(GatewaySmsPlugin.class);
        super.onCreate(savedInstanceState);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null) {
                    if (webView.canGoBack()) {
                        webView.goBack();
                        return;
                    }
                    String url = webView.getUrl();
                    if (url != null && (url.contains("gateway-enroll.html") || url.contains("gateway-sms.html"))) {
                        String baseUrl = getBridge().getLocalUrl();
                        webView.loadUrl((baseUrl != null ? baseUrl : "https://localhost") + "/index.html");
                        return;
                    }
                }
                setEnabled(false);
                getOnBackPressedDispatcher().onBackPressed();
            }
        });
    }
}
