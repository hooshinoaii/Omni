package com.omni.app;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Message;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.ConsoleMessage;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.util.HashMap;
import java.util.Map;

/**
 * «Омни» на телефоне: экран программы — это страница omni.html, упакованная в приложение, в окне WebView.
 * Вся логика (чаты, агенты, проекты) — в самой странице; здесь только то, что страница не умеет сама:
 *
 *   • открывать страницу по настоящему https-адресу (иначе браузер не даёт ей хранилище);
 *   • полосы состояния и навигации, клавиатура — чтобы полю ввода не было тесно;
 *   • кнопка «назад»: закрыть окно, меню, инструкцию, панель — или выйти;
 *   • выбор фото для скрепки и сохранение скачанного в «Загрузки/Омни»;
 *   • ссылки «в новую вкладку» — в браузер.
 */
public class MainActivity extends Activity {
    private static final String TAG = "Omni";

    /** Адрес, по которому WebView открывает программу. По нему в интернет ничего не уходит: страницу отдаёт
     *  само приложение (см. shouldInterceptRequest). Настоящий https-адрес нужен, чтобы браузер считал страницу
     *  «надёжной»: иначе у неё нет своего хранилища. Имя в зоне .localhost зарезервировано и ни к чему не приводит. */
    private static final String HOST = "omni.localhost";
    private static final String START = "https://" + HOST + "/omni.html";

    private static final int DARK_BG = 0xFF161616;          // фон программы в тёмной теме (см. --bg в css/app.css)
    private static final String FOLDER = "Омни";            // подпапка в «Загрузках»
    private static final int PICK_FILE = 1001;

    private FrameLayout root;
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);   // рисуем от края до края, полосы учитываем сами

        root = new FrameLayout(this);
        root.setId(View.generateViewId());
        root.setBackgroundColor(DARK_BG);
        root.setOnApplyWindowInsetsListener(this::onInsets);
        setContentView(root);
        showChrome(true, DARK_BG);
        createWebView();
    }

    /* ================= Полосы экрана и клавиатура ================= */

    /** Программа занимает всё окно; сверху, снизу и по бокам отступает ровно на полосы экрана и клавиатуру */
    private WindowInsets onInsets(View v, WindowInsets insets) {
        if (Build.VERSION.SDK_INT < 30) return insets;      // Android 10: полосы и клавиатуру учитывает сама система (adjustResize)
        android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
        int bottom = Math.max(bars.bottom, insets.getInsets(WindowInsets.Type.ime()).bottom);
        if (v.getPaddingLeft() != bars.left || v.getPaddingTop() != bars.top || v.getPaddingRight() != bars.right || v.getPaddingBottom() != bottom)
            v.setPadding(bars.left, bars.top, bars.right, bottom);
        return WindowInsets.CONSUMED;                       // страница узнаёт о них только через свободное место — дважды не учитываем
    }

    private static int backgroundColor(String css, boolean dark) {
        try { return Color.parseColor(css); } catch (Exception e) { return dark ? DARK_BG : 0xFFE9E9E9; }
    }

    /** Цвет под полосами экрана и цвет значков на них — как у темы программы */
    private void showChrome(boolean dark, int bg) {
        getWindow().setBackgroundDrawable(new ColorDrawable(bg));
        if (root != null) root.setBackgroundColor(bg);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                c.setSystemBarsAppearance(dark ? 0 : mask, mask);         // светлая тема — тёмные значки
            }
        } else {
            int flags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            View decor = getWindow().getDecorView();
            decor.setSystemUiVisibility(dark ? decor.getSystemUiVisibility() & ~flags : decor.getSystemUiVisibility() | flags);
        }
    }

    /* ================= Страница ================= */

    private void createWebView() {
        web = new WebView(this);
        web.setBackgroundColor(DARK_BG);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setVerticalScrollBarEnabled(false);
        web.setHorizontalScrollBarEnabled(false);
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);                       // без этого у страницы нет localStorage (настройки)
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportMultipleWindows(true);                  // ссылки «в новой вкладке» ловит onCreateWindow
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);   // «свой сервер» может быть по http — как при открытии с диска
        s.setTextZoom(100);                                 // размер текста задаёт сама программа (Настройки → шрифт), а не системный масштаб
        String ua = s.getUserAgentString();                 // убрать из имени браузера пометку «wv» — сайты принимают страницу как обычный Chrome
        if (ua != null && ua.contains("; wv")) s.setUserAgentString(ua.replace("; wv", ""));

        web.setWebViewClient(new Page());
        web.setWebChromeClient(new Chrome());
        web.setDownloadListener((url, userAgent, disposition, mime, length) -> onDownload(url, disposition, mime));
        web.addJavascriptInterface(new Native(), "OmniNative");
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        web.loadUrl(START);
    }

    private static boolean isOwn(Uri uri) {
        return "https".equals(uri.getScheme()) && HOST.equals(uri.getHost()) && uri.getPort() == -1;
    }

    /** Выдаёт программе её же файлы; всё прочее по этому адресу — «не найдено», в сеть не ходит */
    private static WebResourceResponse asset(MainActivity a, Uri uri) {
        String path = uri.getPath();
        if (path == null || path.length() < 2 || path.indexOf("..") >= 0 || path.indexOf('\\') >= 0 || path.indexOf('\0') >= 0) return NOT_FOUND;
        String rel = path.substring(1);
        try {
            InputStream in = a.getAssets().open(rel);
            String ext = rel.substring(rel.lastIndexOf('.') + 1).toLowerCase();
            String type = ext.equals("html") ? "text/html" : ext.equals("png") ? "image/png" : ext.equals("webmanifest") || ext.equals("json") ? "application/json"
                : ext.equals("svg") ? "image/svg+xml" : ext.equals("js") ? "text/javascript" : ext.equals("css") ? "text/css" : "application/octet-stream";
            boolean text = type.startsWith("text/") || type.endsWith("json") || type.endsWith("xml");
            return new WebResourceResponse(type, text ? "utf-8" : null, in);
        } catch (IOException e) {
            return NOT_FOUND;
        }
    }

    private static final WebResourceResponse NOT_FOUND = new WebResourceResponse("text/plain", null, 404, "Not Found",
        new HashMap<String, String>(), new ByteArrayInputStream(new byte[0]));

    private final class Page extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String scheme = uri.getScheme();
            if (!request.isForMainFrame() || isOwn(uri) || "about".equals(scheme) || "data".equals(scheme) || "blob".equals(scheme) || "javascript".equals(scheme))
                return false;                               // свою страницу и фреймы предпросмотра открывает сам WebView
            openExternal(uri);                              // всё остальное — сайт сервиса, почта, телефон — в другое приложение
            return true;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            return isOwn(uri) ? asset(MainActivity.this, uri) : null;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) Log.e(TAG, "Страница не открылась: " + error.getDescription());
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // Движок страницы аварийно завершился. Если вернуть false — приложение закроется вместе с ним.
            // Данные целы: они в хранилище приложения. Страница просто открывается заново.
            Log.w(TAG, "WebView renderer gone (crashed=" + detail.didCrash() + ") — перезапускаю");
            root.removeView(view);
            view.destroy();
            createWebView();
            return true;
        }
    }

    private final class Chrome extends WebChromeClient {
        @Override
        public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
            // «в новой вкладке» внутри программы вкладок нет: узнаём адрес и открываем его в браузере
            final WebView probe = new WebView(MainActivity.this);
            probe.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                    Uri uri = request.getUrl();
                    probe.stopLoading();
                    probe.destroy();
                    if (!isOwn(uri) && !"data".equals(uri.getScheme()) && !"blob".equals(uri.getScheme()) && !"about".equals(uri.getScheme())) openExternal(uri);
                    return true;
                }
            });
            WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
            transport.setWebView(probe);
            resultMsg.sendToTarget();
            return true;
        }

        @Override
        public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);     // прошлый выбор не завершён — завершаем, иначе новый не откроется
            fileCallback = callback;
            try {
                startActivityForResult(params.createIntent(), PICK_FILE);
                return true;
            } catch (ActivityNotFoundException e) {
                fileCallback = null;
                return false;
            }
        }

        @Override
        public boolean onConsoleMessage(ConsoleMessage m) {                 // сообщения страницы — в общий журнал (adb logcat -s Omni)
            Log.println(m.messageLevel() == ConsoleMessage.MessageLevel.ERROR ? Log.ERROR : Log.DEBUG, TAG,
                "js: " + m.message() + "  (" + m.lineNumber() + ")");
            return true;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != PICK_FILE || fileCallback == null) return;
        fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
        fileCallback = null;
    }

    /* ================= Кнопка «назад» ================= */

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        // Сначала спрашиваем страницу: окно, меню, инструкция, боковая панель, открытый проект или раздел она закрывает сама.
        web.evaluateJavascript("(function(){try{return !!(window.Omni&&Omni.closeTopOverlay&&Omni.closeTopOverlay())}catch(e){return false}})()",
            handled -> {
                if ("true".equals(handled)) return;
                moveTaskToBack(true);                       // закрыть нечего — сворачиваем; при возврате чат остаётся как был
            });
    }

    /* ================= Ссылки наружу ================= */

    private void openExternal(Uri uri) {
        try {
            startActivity(Intent.createChooser(new Intent(Intent.ACTION_VIEW, uri), null));
        } catch (ActivityNotFoundException e) {
            toast("Нет приложения, которое открывает такую ссылку");
        }
    }

    /* ================= Загрузка файлов ================= */

    private static String nameFrom(String disposition, String url, String mime) {
        String name = null;
        if (disposition != null) {
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("filename\\*?=(?:UTF-8'')?\"?([^\";]+)").matcher(disposition);
            if (m.find()) name = m.group(1).trim();
        }
        if (name == null || name.isEmpty()) {
            String last = Uri.parse(url).getLastPathSegment();
            name = last == null ? "file" : last;
        }
        return safeName(name, mime);
    }

    /** Скачивание, не прошедшее через O.download страницы (например, ссылка внутри предпросмотра HTML) */
    private void onDownload(String url, String disposition, String mime) {
        String name = nameFrom(disposition, url, mime);
        if (url.startsWith("data:")) {
            byte[] bytes = decodeDataUrl(url);
            if (bytes == null) toast("Не удалось сохранить «" + name + "»"); else publish(name, mimeOf(url), bytes);
        } else if (url.startsWith("blob:")) {               // содержимое blob: читает только сама страница
            String js = "(function(){fetch(" + JSONObject.quote(url) + ").then(function(r){return r.arrayBuffer()}).then(function(b){var f=new FileReader();"
                + "f.onload=function(){window.OmniNative.saveFile(f.result," + JSONObject.quote(name) + ")};f.readAsDataURL(new Blob([b],{type:" + JSONObject.quote(mime == null ? "" : mime) + "}))})})()";
            web.evaluateJavascript(js, null);
        } else if (url.startsWith("http://") || url.startsWith("https://")) {
            try {
                DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url));
                r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, FOLDER + "/" + name);
                if (mime != null && !mime.isEmpty()) r.setMimeType(mime);
                ((DownloadManager) getSystemService(DOWNLOAD_SERVICE)).enqueue(r);
            } catch (Exception e) {
                toast("Не удалось скачать «" + name + "»");
            }
        }
    }

    /** Окно OmniNative для страницы (в JS — window.OmniNative). Методы вызываются не в потоке интерфейса. */
    private final class Native {
        @JavascriptInterface public String platform() { return "android"; }
        @JavascriptInterface public String version() {
            try { return getPackageManager().getPackageInfo(getPackageName(), 0).versionName; }
            catch (Exception e) { return ""; }
        }

        @JavascriptInterface public void setTheme(boolean dark, String bg) {
            final int color = backgroundColor(bg, dark);
            runOnUiThread(() -> showChrome(dark, color));
        }

        /** Небольшой файл целиком */
        @JavascriptInterface public boolean saveFile(String dataUrl, String name) {
            byte[] bytes = decodeDataUrl(dataUrl);
            return bytes != null && publish(safeName(name, mimeOf(dataUrl)), mimeOf(dataUrl), bytes);
        }

        /* Большой файл (видео, архив) страница передаёт кусками по несколько мегабайт: одну огромную строку через мост не пройти */
        private final Map<String, Pending> pending = new HashMap<>();

        @JavascriptInterface public boolean saveBegin(String id, String name, String mime) {
            Pending p = new Pending(safeName(name, mime), mime == null || mime.isEmpty() ? "application/octet-stream" : mime);
            try {
                p.tmp = File.createTempFile("omni-", ".part", getCacheDir());
                p.out = new FileOutputStream(p.tmp);
            } catch (IOException e) {
                return false;
            }
            pending.put(id, p);
            return true;
        }

        @JavascriptInterface public boolean saveChunk(String id, String dataUrl) {
            Pending p = pending.get(id);
            byte[] bytes = p == null ? null : decodeDataUrl(dataUrl);
            if (bytes == null) return false;
            try {
                p.out.write(bytes);
                return true;
            } catch (IOException e) {
                return false;
            }
        }

        @JavascriptInterface public boolean saveEnd(String id) {
            Pending p = pending.remove(id);
            if (p == null) return false;
            try {
                p.out.close();
            } catch (IOException e) {
                p.tmp.delete();
                return false;
            }
            boolean ok = publishStream(p.name, p.mime, p.tmp);
            p.tmp.delete();
            return ok;
        }
    }

    private static final class Pending {
        final String name, mime;
        File tmp;
        FileOutputStream out;
        Pending(String name, String mime) { this.name = name; this.mime = mime; }
    }

    private static byte[] decodeDataUrl(String dataUrl) {
        if (dataUrl == null) return null;
        int comma = dataUrl.indexOf(',');
        if (!dataUrl.startsWith("data:") || comma < 0) return null;
        String meta = dataUrl.substring(5, comma), payload = dataUrl.substring(comma + 1);
        try {
            if (meta.contains(";base64") || meta.endsWith(";base64")) return Base64.decode(payload, Base64.DEFAULT);
            return URLDecoder.decode(payload, "utf-8").getBytes("utf-8");
        } catch (Exception e) {
            return null;
        }
    }

    private static String mimeOf(String dataUrl) {
        if (dataUrl == null || !dataUrl.startsWith("data:")) return "";
        String meta = dataUrl.substring(5, Math.max(5, dataUrl.indexOf(',') < 0 ? dataUrl.length() : dataUrl.indexOf(',')));
        String type = meta.split(";")[0].trim();
        return type.isEmpty() ? "application/octet-stream" : type;
    }

    /** Имя файла без разделителей и служебных символов (оно попадает в путь в «Загрузках») */
    private static String safeName(String name, String mime) {
        String s = name == null ? "" : name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", " ").trim();
        if (s.isEmpty() || s.equals(".") || s.equals("..")) s = "file." + extension(mime);
        return s.length() > 120 ? s.substring(0, 120) : s;
    }

    private static String extension(String mime) {
        if (mime == null) return "bin";
        switch (mime.split(";")[0].trim()) {
            case "text/html": return "html";
            case "text/plain": case "text/markdown": return "txt";
            case "application/json": return "json";
            case "application/zip": return "zip";
            case "image/png": return "png";
            case "image/jpeg": return "jpg";
            case "image/webp": return "webp";
            case "image/gif": return "gif";
            case "image/svg+xml": return "svg";
            case "video/mp4": return "mp4";
            case "audio/mpeg": return "mp3";
            case "audio/wav": return "wav";
            case "application/pdf": return "pdf";
            default: return "bin";
        }
    }

    /** Положить файл в «Загрузки/Омни» (общая папка, видна в любом файловом менеджере) */
    private boolean publish(String name, String mime, byte[] bytes) {
        File tmp = null;
        try {
            tmp = File.createTempFile("omni-", ".part", getCacheDir());
            try (FileOutputStream out = new FileOutputStream(tmp)) { out.write(bytes); }
            return publishStream(name, mime, tmp);
        } catch (IOException e) {
            return false;
        } finally {
            if (tmp != null) tmp.delete();
        }
    }

    private boolean publishStream(String name, String mime, File source) {
        boolean ok = false;
        try {
            ContentResolver r = getContentResolver();
            ContentValues v = new ContentValues();
            v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/" + FOLDER);
            v.put(MediaStore.MediaColumns.IS_PENDING, 1);                    // файл появится в «Загрузках», когда будет записан целиком
            Uri uri = r.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (uri != null) {
                try (InputStream in = new FileInputStream(source); OutputStream out = r.openOutputStream(uri)) {
                    byte[] buf = new byte[1 << 16];
                    int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    v.clear();
                    v.put(MediaStore.MediaColumns.IS_PENDING, 0);
                    r.update(uri, v, null, null);
                    ok = true;
                } catch (IOException e) {
                    r.delete(uri, null, null);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Не удалось сохранить " + name, e);
        }
        final boolean saved = ok;
        final String text = saved ? "Сохранено: Загрузки/" + FOLDER + "/" + name : "Не удалось сохранить «" + name + "»";
        runOnUiThread(() -> Toast.makeText(this, text, saved ? Toast.LENGTH_SHORT : Toast.LENGTH_LONG).show());
        return ok;
    }

    private void toast(String text) {
        runOnUiThread(() -> Toast.makeText(this, text, Toast.LENGTH_SHORT).show());
    }

    /* ================= Жизненный цикл ================= */

    @Override
    protected void onPause() {
        if (web != null) web.onPause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            root.removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
