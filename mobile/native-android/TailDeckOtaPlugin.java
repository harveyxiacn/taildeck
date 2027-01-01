package dev.taildeck.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

@CapacitorPlugin(name = "TailDeckOta")
public class TailDeckOtaPlugin extends Plugin {
    private static final String TAG = "TailDeckOta";
    public static final String PREFS_NAME = "taildeck_ota_prefs";
    public static final String KEY_ACTIVE_BUNDLE_PATH = "active_bundle_path";
    public static final String KEY_ACTIVE_BUNDLE_VERSION = "active_bundle_version";
    public static final String KEY_PENDING_CONFIRM = "pending_confirm";
    public static final String KEY_PENDING_ATTEMPTS = "pending_attempts";
    public static final String KEY_LAST_FAILED_VERSION = "last_failed_version";

    private static final int CONNECT_TIMEOUT_MS = 20_000;
    private static final int READ_TIMEOUT_MS = 60_000;
    private static final int MAX_REDIRECTS = 5;
    private static final long MAX_DOWNLOAD_BYTES = 150L * 1024L * 1024L;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    public static SharedPreferences getOtaPrefs(Context context) {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        Context context = getContext();
        JSObject ret = new JSObject();
        try {
            PackageManager pm = context.getPackageManager();
            PackageInfo info = pm.getPackageInfo(context.getPackageName(), 0);
            long versionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? info.getLongVersionCode()
                : info.versionCode;
            ret.put("versionName", info.versionName != null ? info.versionName : "0.0.0");
            ret.put("versionCode", versionCode);
            ret.put("packageName", context.getPackageName());
            boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || pm.canRequestPackageInstalls();
            ret.put("canInstallPackages", canInstall);

            SharedPreferences prefs = getOtaPrefs(context);
            String activePath = prefs.getString(KEY_ACTIVE_BUNDLE_PATH, null);
            String activeVersion = prefs.getString(KEY_ACTIVE_BUNDLE_VERSION, null);
            if (activePath != null && activeVersion != null && new File(activePath, "index.html").isFile()) {
                ret.put("activeWebBundleVersion", activeVersion);
            } else {
                ret.put("activeWebBundleVersion", JSObject.NULL);
            }
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取应用版本信息失败: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void notifyAppReady(PluginCall call) {
        SharedPreferences prefs = getOtaPrefs(getContext());
        if (prefs.getBoolean(KEY_PENDING_CONFIRM, false)) {
            prefs.edit()
                .putBoolean(KEY_PENDING_CONFIRM, false)
                .putInt(KEY_PENDING_ATTEMPTS, 0)
                .apply();
            Log.i(TAG, "OTA web bundle confirmed healthy: " + prefs.getString(KEY_ACTIVE_BUNDLE_VERSION, "unknown"));
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void downloadAndInstallApk(PluginCall call) {
        String rawUrl = call.getString("url", "").trim();
        String expectedSha = call.getString("sha256", "").trim().toLowerCase(Locale.ROOT);
        String token = call.getString("token", "");

        if (rawUrl.isEmpty() || (!rawUrl.startsWith("https://") && !rawUrl.startsWith("http://"))) {
            call.reject("无效的 APK 下载地址");
            return;
        }
        if (!expectedSha.isEmpty() && !expectedSha.matches("^[0-9a-f]{64}$")) {
            call.reject("SHA-256 校验值格式无效");
            return;
        }

        executor.execute(() -> {
            File otaCacheDir = new File(getContext().getCacheDir(), "ota");
            if (!otaCacheDir.exists() && !otaCacheDir.mkdirs()) {
                call.reject("无法创建 APK 缓存目录");
                return;
            }
            File tempApk = new File(otaCacheDir, "TailDeck-update.apk.tmp");
            File finalApk = new File(otaCacheDir, "TailDeck-update.apk");

            try {
                String actualSha = downloadFileWithSha256(rawUrl, token, tempApk, "apk");
                if (!expectedSha.isEmpty() && !actualSha.equalsIgnoreCase(expectedSha)) {
                    //noinspection ResultOfMethodCallIgnored
                    tempApk.delete();
                    call.reject("APK SHA-256 校验不匹配，已中止安装（期望 " + expectedSha.substring(0, 12) + "...，实际 " + actualSha.substring(0, 12) + "...）");
                    return;
                }
                if (finalApk.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    finalApk.delete();
                }
                if (!tempApk.renameTo(finalApk)) {
                    call.reject("保存 APK 文件失败");
                    return;
                }

                getActivity().runOnUiThread(() -> {
                    try {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                            && !getContext().getPackageManager().canRequestPackageInstalls()) {
                            Intent settingsIntent = new Intent(
                                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:" + getContext().getPackageName())
                            );
                            settingsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            getContext().startActivity(settingsIntent);

                            JSObject ret = new JSObject();
                            ret.put("started", false);
                            ret.put("needsPermission", true);
                            call.resolve(ret);
                            return;
                        }

                        Uri apkUri = FileProvider.getUriForFile(
                            getContext(),
                            getContext().getPackageName() + ".fileprovider",
                            finalApk
                        );
                        Intent installIntent = new Intent(Intent.ACTION_VIEW);
                        installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                        installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        getContext().startActivity(installIntent);

                        JSObject ret = new JSObject();
                        ret.put("started", true);
                        ret.put("needsPermission", false);
                        call.resolve(ret);
                    } catch (Exception uiErr) {
                        call.reject("调起 Android 安装器失败: " + uiErr.getMessage(), uiErr);
                    }
                });
            } catch (Exception e) {
                if (tempApk.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    tempApk.delete();
                }
                call.reject("APK 下载失败: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void applyWebBundle(PluginCall call) {
        String rawUrl = call.getString("url", "").trim();
        String expectedSha = call.getString("sha256", "").trim().toLowerCase(Locale.ROOT);
        String version = call.getString("version", "").trim();
        String token = call.getString("token", "");

        if (rawUrl.isEmpty() || (!rawUrl.startsWith("https://") && !rawUrl.startsWith("http://"))) {
            call.reject("无效的 Web Bundle 下载地址");
            return;
        }
        if (version.isEmpty() || !version.matches("^[A-Za-z0-9._-]{1,64}$")) {
            call.reject("无效的 Web Bundle 版本号");
            return;
        }
        if (!expectedSha.isEmpty() && !expectedSha.matches("^[0-9a-f]{64}$")) {
            call.reject("SHA-256 校验值格式无效");
            return;
        }

        executor.execute(() -> {
            File bundlesRoot = new File(getContext().getFilesDir(), "ota-bundles");
            File tempZip = new File(getContext().getCacheDir(), "web-bundle-" + version + ".zip.tmp");
            File stagingDir = new File(bundlesRoot, version + ".staging");
            File targetDir = new File(bundlesRoot, version);

            try {
                if (!bundlesRoot.exists() && !bundlesRoot.mkdirs()) {
                    throw new IOException("无法创建热更新目录");
                }
                String actualSha = downloadFileWithSha256(rawUrl, token, tempZip, "web-bundle");
                if (!expectedSha.isEmpty() && !actualSha.equalsIgnoreCase(expectedSha)) {
                    throw new IOException("Web Bundle SHA-256 校验失败，已拒绝热更新");
                }

                deleteRecursively(stagingDir);
                if (!stagingDir.mkdirs()) {
                    throw new IOException("无法创建临时解压目录");
                }
                unzipSafely(tempZip, stagingDir);

                // Support both root-level index.html and single nested dist/ folder inside zip
                File bundleRoot = stagingDir;
                if (!new File(bundleRoot, "index.html").isFile()) {
                    File nestedDist = new File(stagingDir, "dist");
                    if (new File(nestedDist, "index.html").isFile()) {
                        bundleRoot = nestedDist;
                    } else {
                        throw new IOException("压缩包中缺少 index.html");
                    }
                }

                deleteRecursively(targetDir);
                if (!bundleRoot.renameTo(targetDir)) {
                    throw new IOException("无法激活新的 Web Bundle 目录");
                }
                if (stagingDir.exists()) {
                    deleteRecursively(stagingDir);
                }
                //noinspection ResultOfMethodCallIgnored
                tempZip.delete();

                // Clean up older bundles except the newly activated one
                File[] existing = bundlesRoot.listFiles();
                if (existing != null) {
                    for (File child : existing) {
                        if (!child.getAbsolutePath().equals(targetDir.getAbsolutePath())) {
                            deleteRecursively(child);
                        }
                    }
                }

                SharedPreferences prefs = getOtaPrefs(getContext());
                prefs.edit()
                    .putString(KEY_ACTIVE_BUNDLE_PATH, targetDir.getAbsolutePath())
                    .putString(KEY_ACTIVE_BUNDLE_VERSION, version)
                    .putBoolean(KEY_PENDING_CONFIRM, true)
                    .putInt(KEY_PENDING_ATTEMPTS, 0)
                    .apply();

                getActivity().runOnUiThread(() -> {
                    JSObject ret = new JSObject();
                    ret.put("applied", true);
                    ret.put("version", version);
                    call.resolve(ret);

                    if (getBridge() != null) {
                        getBridge().setServerBasePath(targetDir.getAbsolutePath());
                    }
                });
            } catch (Exception e) {
                deleteRecursively(stagingDir);
                if (tempZip.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    tempZip.delete();
                }
                call.reject("Web Bundle 热更新失败: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void rollbackWebBundle(PluginCall call) {
        SharedPreferences prefs = getOtaPrefs(getContext());
        String activePath = prefs.getString(KEY_ACTIVE_BUNDLE_PATH, null);
        prefs.edit()
            .remove(KEY_ACTIVE_BUNDLE_PATH)
            .remove(KEY_ACTIVE_BUNDLE_VERSION)
            .putBoolean(KEY_PENDING_CONFIRM, false)
            .putInt(KEY_PENDING_ATTEMPTS, 0)
            .apply();

        // Also clear Capacitor's persisted server base path so next launch loads built-in assets
        SharedPreferences capPrefs = getContext().getSharedPreferences("CapWebViewSettings", Context.MODE_PRIVATE);
        capPrefs.edit().remove("serverBasePath").apply();

        if (activePath != null) {
            deleteRecursively(new File(activePath));
        }

        getActivity().runOnUiThread(() -> {
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);

            if (getBridge() != null) {
                getBridge().setServerAssetPath("public");
            }
        });
    }

    private String downloadFileWithSha256(String urlStr, String token, File dest, String phase) throws Exception {
        String currentUrl = urlStr;
        HttpURLConnection conn = null;

        try {
            for (int redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
                URL url = new URL(currentUrl);
                conn = (HttpURLConnection) url.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(READ_TIMEOUT_MS);
                conn.setRequestMethod("GET");
                conn.setRequestProperty("User-Agent", "TailDeck-Android-OTA");
                if (token != null && !token.isEmpty() && redirect == 0) {
                    conn.setRequestProperty("Authorization", "Bearer " + token);
                }

                int code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307
                    || code == 308) {
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    conn = null;
                    if (location == null || location.isEmpty()) {
                        throw new IOException("重定向缺少 Location 头");
                    }
                    currentUrl = new URL(url, location).toString();
                    continue;
                }

                if (code < 200 || code >= 300) {
                    throw new IOException("HTTP " + code);
                }
                break;
            }

            if (conn == null) {
                throw new IOException("重定向次数过多");
            }

            long total = conn.getContentLengthLong();
            if (total > MAX_DOWNLOAD_BYTES) {
                throw new IOException("下载文件超过允许上限");
            }

            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long loaded = 0L;
            long lastEmitMs = 0L;

            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 FileOutputStream out = new FileOutputStream(dest)) {
                byte[] buf = new byte[32 * 1024];
                int n;
                while ((n = in.read(buf)) != -1) {
                    loaded += n;
                    if (loaded > MAX_DOWNLOAD_BYTES) {
                        throw new IOException("下载文件体积超出限制");
                    }
                    digest.update(buf, 0, n);
                    out.write(buf, 0, n);

                    long now = System.currentTimeMillis();
                    if (now - lastEmitMs >= 150L) {
                        lastEmitMs = now;
                        emitProgress(phase, loaded, total);
                    }
                }
                out.getFD().sync();
            }

            emitProgress(phase, loaded, total > 0 ? total : loaded);
            return bytesToHex(digest.digest());
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private void emitProgress(String phase, long loaded, long total) {
        JSObject ev = new JSObject();
        ev.put("phase", phase);
        ev.put("loaded", loaded);
        ev.put("total", total > 0 ? total : loaded);
        int pct = total > 0 ? (int) Math.min(100, Math.round((loaded * 100.0) / total)) : 0;
        ev.put("percent", pct);
        notifyListeners("otaDownloadProgress", ev);
    }

    private static void unzipSafely(File zipFile, File destDir) throws IOException {
        String canonicalDest = destDir.getCanonicalPath() + File.separator;
        long totalExtracted = 0L;
        int entryCount = 0;

        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(zipFile)))) {
            ZipEntry entry;
            byte[] buf = new byte[16 * 1024];
            while ((entry = zis.getNextEntry()) != null) {
                entryCount++;
                if (entryCount > 2000) {
                    throw new IOException("Web Bundle 文件数量超限");
                }
                File outFile = new File(destDir, entry.getName());
                String canonicalOut = outFile.getCanonicalPath();
                if (!canonicalOut.startsWith(canonicalDest)) {
                    throw new IOException("检测到非法压缩包路径: " + entry.getName());
                }
                if (entry.isDirectory()) {
                    if (!outFile.exists() && !outFile.mkdirs()) {
                        throw new IOException("无法创建目录: " + outFile.getName());
                    }
                } else {
                    File parent = outFile.getParentFile();
                    if (parent != null && !parent.exists() && !parent.mkdirs()) {
                        throw new IOException("无法创建父目录: " + parent.getName());
                    }
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        int n;
                        while ((n = zis.read(buf)) != -1) {
                            totalExtracted += n;
                            if (totalExtracted > MAX_DOWNLOAD_BYTES) {
                                throw new IOException("Web Bundle 解压总大小超限");
                            }
                            fos.write(buf, 0, n);
                        }
                    }
                }
                zis.closeEntry();
            }
        }
    }

    private static void deleteRecursively(File target) {
        if (target == null || !target.exists()) return;
        if (target.isDirectory()) {
            File[] children = target.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursively(child);
                }
            }
        }
        //noinspection ResultOfMethodCallIgnored
        target.delete();
    }

    private static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        }
        return sb.toString();
    }
}
