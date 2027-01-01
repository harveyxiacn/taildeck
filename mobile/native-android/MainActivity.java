package dev.taildeck.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.util.Log;

import com.getcapacitor.BridgeActivity;

import java.io.File;

public class MainActivity extends BridgeActivity {
    private static final String TAG = "TailDeckMain";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TailDeckOtaPlugin.class);
        runWebBundleWatchdog();
        super.onCreate(savedInstanceState);
    }

    /**
     * Watchdog for OTA Web Bundles:
     * If a freshly applied bundle crashed or failed to call notifyAppReady() on the previous boot,
     * automatically clear CapWebViewSettings.serverBasePath before Capacitor initializes the WebView
     * so the app safely falls back to the built-in APK assets.
     */
    private void runWebBundleWatchdog() {
        SharedPreferences prefs = TailDeckOtaPlugin.getOtaPrefs(this);
        String activePath = prefs.getString(TailDeckOtaPlugin.KEY_ACTIVE_BUNDLE_PATH, null);
        if (activePath == null || activePath.isEmpty()) {
            return;
        }

        File indexFile = new File(activePath, "index.html");
        boolean pendingConfirm = prefs.getBoolean(TailDeckOtaPlugin.KEY_PENDING_CONFIRM, false);
        int attempts = prefs.getInt(TailDeckOtaPlugin.KEY_PENDING_ATTEMPTS, 0);

        if (!indexFile.isFile() || (pendingConfirm && attempts >= 1)) {
            String failedVer = prefs.getString(TailDeckOtaPlugin.KEY_ACTIVE_BUNDLE_VERSION, "unknown");
            Log.w(TAG, "OTA watchdog reverting unconfirmed/missing web bundle: " + failedVer);
            prefs.edit()
                .remove(TailDeckOtaPlugin.KEY_ACTIVE_BUNDLE_PATH)
                .remove(TailDeckOtaPlugin.KEY_ACTIVE_BUNDLE_VERSION)
                .putBoolean(TailDeckOtaPlugin.KEY_PENDING_CONFIRM, false)
                .putInt(TailDeckOtaPlugin.KEY_PENDING_ATTEMPTS, 0)
                .putString(TailDeckOtaPlugin.KEY_LAST_FAILED_VERSION, failedVer)
                .apply();

            SharedPreferences capPrefs = getSharedPreferences("CapWebViewSettings", Context.MODE_PRIVATE);
            capPrefs.edit().remove("serverBasePath").apply();
            return;
        }

        if (pendingConfirm) {
            // Allow one cold boot to call notifyAppReady(); if it crashes before doing so,
            // the next launch sees attempts >= 1 and automatically rolls back.
            prefs.edit().putInt(TailDeckOtaPlugin.KEY_PENDING_ATTEMPTS, attempts + 1).apply();
        }
    }
}
