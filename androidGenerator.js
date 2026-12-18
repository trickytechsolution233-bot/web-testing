const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, "\\'");
}

function escapeJavaString(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '');
}

function normalizeHexColor(hex, fallback) {
  if (typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex.trim())) {
    return hex.trim().toUpperCase();
  }
  return fallback;
}

function darkenHex(hex, factor = 0.72) {
  const clean = normalizeHexColor(hex, '#7C3AED').slice(1);
  const r = Math.max(0, Math.min(255, Math.floor(parseInt(clean.slice(0, 2), 16) * factor)));
  const g = Math.max(0, Math.min(255, Math.floor(parseInt(clean.slice(2, 4), 16) * factor)));
  const b = Math.max(0, Math.min(255, Math.floor(parseInt(clean.slice(4, 6), 16) * factor)));
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function buildFallbackSvg(appName, accentColor) {
  const words = (appName || 'Web App').trim().split(/\s+/).filter(Boolean);
  const initials =
    words.length >= 2
      ? (words[0][0] + words[1][0]).toUpperCase()
      : (words[0] || 'W2A').slice(0, 2).toUpperCase();
  const safeInitials = escapeXml(initials);
  const primary = normalizeHexColor(accentColor, '#7C3AED');
  const darker = darkenHex(primary, 0.55);

  return Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${primary}"/>
          <stop offset="100%" stop-color="${darker}"/>
        </linearGradient>
      </defs>
      <rect width="512" height="512" rx="112" fill="url(#bg)"/>
      <text x="256" y="292" font-family="Arial, Helvetica, sans-serif" font-size="184" font-weight="800" fill="#FFFFFF" text-anchor="middle">${safeInitials}</text>
    </svg>
  `);
}

async function generateIcons(resDir, iconBuffer, appName, accentColor) {
  const sourceBuffer = iconBuffer || buildFallbackSvg(appName, accentColor);

  const densities = [
    { name: 'mipmap-mdpi', size: 48 },
    { name: 'mipmap-hdpi', size: 72 },
    { name: 'mipmap-xhdpi', size: 96 },
    { name: 'mipmap-xxhdpi', size: 144 },
    { name: 'mipmap-xxxhdpi', size: 192 },
  ];

  // Ensure base square image works cleanly
  const normalizedPng = await sharp(sourceBuffer)
    .resize(512, 512, { fit: 'cover' })
    .png()
    .toBuffer();

  for (const d of densities) {
    const dir = path.join(resDir, d.name);
    fs.mkdirSync(dir, { recursive: true });

    const squareIcon = await sharp(normalizedPng)
      .resize(d.size, d.size, { fit: 'cover' })
      .png()
      .toBuffer();

    fs.writeFileSync(path.join(dir, 'ic_launcher.png'), squareIcon);

    const circleMask = Buffer.from(
      `<svg width="${d.size}" height="${d.size}"><circle cx="${d.size / 2}" cy="${d.size / 2}" r="${d.size / 2}" fill="#fff"/></svg>`
    );

    const roundIcon = await sharp(squareIcon)
      .composite([{ input: circleMask, blend: 'dest-in' }])
      .png()
      .toBuffer();

    fs.writeFileSync(path.join(dir, 'ic_launcher_round.png'), roundIcon);
  }

  const drawableDir = path.join(resDir, 'drawable');
  fs.mkdirSync(drawableDir, { recursive: true });
  const splashLogo = await sharp(normalizedPng)
    .resize(256, 256, { fit: 'cover' })
    .png()
    .toBuffer();
  fs.writeFileSync(path.join(drawableDir, 'splash_logo.png'), splashLogo);
}

function writeTextFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

async function generateAndroidProject({ projectDir, config, iconBuffer, compileSdk = 34 }) {
  const pkgPath = config.packageName.replace(/\./g, '/');
  const javaDir = path.join(projectDir, 'app', 'src', 'main', 'java', pkgPath);
  const resDir = path.join(projectDir, 'app', 'src', 'main', 'res');

  const themeColor = normalizeHexColor(config.themeColor, '#7C3AED');
  const themeColorDark = darkenHex(themeColor, 0.72);
  const splashBgColor = normalizeHexColor(config.splashBgColor, '#0F0A1E');
  const parsedUrl = new URL(config.websiteUrl);
  const targetHost = parsedUrl.hostname.toLowerCase();

  // 1. settings.gradle
  writeTextFile(
    path.join(projectDir, 'settings.gradle'),
    `pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "Web2ApkGeneratedApp"
include ':app'
`
  );

  // 2. root build.gradle
  writeTextFile(
    path.join(projectDir, 'build.gradle'),
    `plugins {
    id 'com.android.application' version '8.5.2' apply false
}
`
  );

  // 3. gradle.properties
  writeTextFile(
    path.join(projectDir, 'gradle.properties'),
    `org.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8
android.useAndroidX=true
android.nonTransitiveRClass=true
`
  );

  // 4. app/build.gradle (reads signing config strictly from environment variables)
  writeTextFile(
    path.join(projectDir, 'app', 'build.gradle'),
    `plugins {
    id 'com.android.application'
}

android {
    namespace '${config.packageName}'
    compileSdk ${compileSdk}

    defaultConfig {
        applicationId '${config.packageName}'
        minSdk 24
        targetSdk ${compileSdk}
        versionCode ${config.versionCode}
        versionName '${escapeJavaString(config.appVersion)}'
    }

    signingConfigs {
        release {
            def sf = System.getenv("WEB2APK_STORE_FILE")
            if (sf != null && !sf.isEmpty()) {
                storeFile file(sf)
                storePassword System.getenv("WEB2APK_STORE_PASSWORD")
                keyAlias System.getenv("WEB2APK_KEY_ALIAS")
                keyPassword System.getenv("WEB2APK_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            minifyEnabled false
            signingConfig signingConfigs.release
        }
    }

    compileOptions {
        sourceCompatibility JavaVersion.VERSION_17
        targetCompatibility JavaVersion.VERSION_17
    }
}

dependencies {
    implementation platform('org.jetbrains.kotlin:kotlin-bom:1.8.22')
    implementation 'androidx.appcompat:appcompat:1.7.0'
    implementation 'androidx.swiperefreshlayout:swiperefreshlayout:1.1.0'
}
`
  );

  // 5. AndroidManifest.xml
  const orientationAttr =
    config.orientation === 'portrait' || config.orientation === 'landscape'
      ? `android:screenOrientation="${config.orientation}"`
      : '';

  const splashLauncherIntent = config.splashScreen
    ? `        <activity
            android:name=".SplashActivity"
            android:exported="true"
            android:theme="@style/SplashTheme"
            ${orientationAttr}>
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>

        <activity
            android:name=".MainActivity"
            android:exported="false"
            android:configChanges="orientation|screenSize|keyboardHidden|smallestScreenSize|screenLayout"
            android:windowSoftInputMode="adjustResize"
            ${orientationAttr} />`
    : `        <activity
            android:name=".MainActivity"
            android:exported="true"
            android:configChanges="orientation|screenSize|keyboardHidden|smallestScreenSize|screenLayout"
            android:windowSoftInputMode="adjustResize"
            ${orientationAttr}>
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>`;

  writeTextFile(
    path.join(projectDir, 'app', 'src', 'main', 'AndroidManifest.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />

    <queries>
        <intent>
            <action android:name="android.intent.action.VIEW" />
            <data android:scheme="https" />
        </intent>
        <intent>
            <action android:name="android.intent.action.VIEW" />
            <data android:scheme="http" />
        </intent>
    </queries>

    <application
        android:allowBackup="true"
        android:icon="@mipmap/ic_launcher"
        android:roundIcon="@mipmap/ic_launcher_round"
        android:label="@string/app_name"
        android:supportsRtl="true"
        android:theme="@style/AppTheme"
        android:usesCleartextTraffic="${config.allowCleartext ? 'true' : 'false'}">

${splashLauncherIntent}

    </application>
</manifest>
`
  );

  // 6. Resources: strings.xml, colors.xml, styles.xml
  writeTextFile(
    path.join(resDir, 'values', 'strings.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">${escapeXml(config.appName)}</string>
    <string name="splash_tagline">${escapeXml(config.splashTagline || 'Loading experience...')}</string>
    <string name="offline_title">No Internet Connection</string>
    <string name="offline_message">Please check your Wi-Fi or mobile data connection and try again.</string>
    <string name="retry_button">Retry Connection</string>
</resources>
`
  );

  writeTextFile(
    path.join(resDir, 'values', 'colors.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="colorPrimary">${themeColor}</color>
    <color name="colorPrimaryDark">${themeColorDark}</color>
    <color name="colorAccent">${themeColor}</color>
    <color name="splashBackground">${splashBgColor}</color>
    <color name="offlineBackground">#0B0816</color>
    <color name="textPrimary">#F5F3FF</color>
    <color name="textMuted">#A79BC9</color>
</resources>
`
  );

  writeTextFile(
    path.join(resDir, 'values', 'styles.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="AppTheme" parent="Theme.AppCompat.DayNight.NoActionBar">
        <item name="colorPrimary">@color/colorPrimary</item>
        <item name="colorPrimaryDark">@color/colorPrimaryDark</item>
        <item name="colorAccent">@color/colorAccent</item>
        <item name="android:statusBarColor">@color/colorPrimaryDark</item>
        <item name="android:windowFullscreen">${config.fullscreenMode ? 'true' : 'false'}</item>
    </style>

    <style name="SplashTheme" parent="Theme.AppCompat.DayNight.NoActionBar">
        <item name="android:windowBackground">@color/splashBackground</item>
        <item name="android:statusBarColor">@color/splashBackground</item>
        <item name="android:windowFullscreen">${config.fullscreenMode ? 'true' : 'false'}</item>
    </style>
</resources>
`
  );

  // 7. Layouts
  writeTextFile(
    path.join(resDir, 'layout', 'activity_main.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<FrameLayout xmlns:android="http://schemas.android.com/apk/res/android"
    android:layout_width="match_parent"
    android:layout_height="match_parent"
    android:background="@color/offlineBackground">

    <androidx.swiperefreshlayout.widget.SwipeRefreshLayout
        android:id="@+id/swipeRefresh"
        android:layout_width="match_parent"
        android:layout_height="match_parent">

        <WebView
            android:id="@+id/webView"
            android:layout_width="match_parent"
            android:layout_height="match_parent" />

    </androidx.swiperefreshlayout.widget.SwipeRefreshLayout>

    <ProgressBar
        android:id="@+id/loadingProgress"
        style="?android:attr/progressBarStyleHorizontal"
        android:layout_width="match_parent"
        android:layout_height="4dp"
        android:layout_gravity="top"
        android:max="100"
        android:progressTint="@color/colorAccent"
        android:visibility="gone" />

    <LinearLayout
        android:id="@+id/offlineOverlay"
        android:layout_width="match_parent"
        android:layout_height="match_parent"
        android:background="@color/offlineBackground"
        android:gravity="center"
        android:orientation="vertical"
        android:padding="32dp"
        android:visibility="gone">

        <TextView
            android:layout_width="wrap_content"
            android:layout_height="wrap_content"
            android:text="@string/offline_title"
            android:textColor="@color/textPrimary"
            android:textSize="20sp"
            android:textStyle="bold" />

        <TextView
            android:layout_width="wrap_content"
            android:layout_height="wrap_content"
            android:layout_marginTop="10dp"
            android:gravity="center"
            android:text="@string/offline_message"
            android:textColor="@color/textMuted"
            android:textSize="14sp" />

        <Button
            android:id="@+id/retryButton"
            android:layout_width="wrap_content"
            android:layout_height="wrap_content"
            android:layout_marginTop="22dp"
            android:backgroundTint="@color/colorPrimary"
            android:paddingLeft="24dp"
            android:paddingRight="24dp"
            android:text="@string/retry_button"
            android:textAllCaps="false"
            android:textColor="#FFFFFF" />
    </LinearLayout>
</FrameLayout>
`
  );

  if (config.splashScreen) {
    writeTextFile(
      path.join(resDir, 'layout', 'activity_splash.xml'),
      `<?xml version="1.0" encoding="utf-8"?>
<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android"
    android:layout_width="match_parent"
    android:layout_height="match_parent"
    android:background="@color/splashBackground"
    android:gravity="center"
    android:orientation="vertical"
    android:padding="32dp">

    <ImageView
        android:id="@+id/splashLogo"
        android:layout_width="104dp"
        android:layout_height="104dp"
        android:contentDescription="@string/app_name"
        android:src="@drawable/splash_logo" />

    <TextView
        android:layout_width="wrap_content"
        android:layout_height="wrap_content"
        android:layout_marginTop="18dp"
        android:text="@string/app_name"
        android:textColor="@color/textPrimary"
        android:textSize="24sp"
        android:textStyle="bold" />

    <TextView
        android:layout_width="wrap_content"
        android:layout_height="wrap_content"
        android:layout_marginTop="6dp"
        android:text="@string/splash_tagline"
        android:textColor="@color/textMuted"
        android:textSize="14sp" />

    <ProgressBar
        android:layout_width="28dp"
        android:layout_height="28dp"
        android:layout_marginTop="28dp"
        android:indeterminateTint="@color/colorAccent" />
</LinearLayout>
`
    );

    writeTextFile(
      path.join(javaDir, 'SplashActivity.java'),
      `package ${config.packageName};

import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

public class SplashActivity extends AppCompatActivity {
    private static final boolean FULLSCREEN_MODE = ${config.fullscreenMode ? 'true' : 'false'};

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_splash);

        if (FULLSCREEN_MODE) {
            WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
            WindowInsetsControllerCompat controller = new WindowInsetsControllerCompat(getWindow(), getWindow().getDecorView());
            controller.hide(WindowInsetsCompat.Type.systemBars());
            controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        }

        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            startActivity(new Intent(SplashActivity.this, MainActivity.class));
            finish();
        }, 1200);
    }
}
`
    );
  }

  // 8. MainActivity.java
  writeTextFile(
    path.join(javaDir, 'MainActivity.java'),
    `package ${config.packageName};

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;

public class MainActivity extends AppCompatActivity {

    private static final String TARGET_URL = "${escapeJavaString(config.websiteUrl)}";
    private static final String TARGET_HOST = "${escapeJavaString(targetHost)}";
    private static final boolean FULLSCREEN_MODE = ${config.fullscreenMode ? 'true' : 'false'};
    private static final boolean PULL_TO_REFRESH = ${config.pullToRefresh ? 'true' : 'false'};
    private static final boolean BACK_NAVIGATION = ${config.backNavigation ? 'true' : 'false'};
    private static final boolean LOADING_INDICATOR = ${config.loadingIndicator ? 'true' : 'false'};
    private static final boolean OFFLINE_DETECTION = ${config.offlineDetection ? 'true' : 'false'};
    private static final boolean JAVASCRIPT_ENABLED = ${config.javascriptEnabled ? 'true' : 'false'};
    private static final boolean ALLOW_CLEARTEXT = ${config.allowCleartext ? 'true' : 'false'};
    private static final String EXTERNAL_LINKS_MODE = "${escapeJavaString(config.externalLinks)}";

    private WebView webView;
    private SwipeRefreshLayout swipeRefresh;
    private ProgressBar loadingProgress;
    private LinearLayout offlineOverlay;
    private long lastBackPressMs = 0L;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        if (FULLSCREEN_MODE) {
            applyFullscreen();
        }

        webView = findViewById(R.id.webView);
        swipeRefresh = findViewById(R.id.swipeRefresh);
        loadingProgress = findViewById(R.id.loadingProgress);
        offlineOverlay = findViewById(R.id.offlineOverlay);
        Button retryButton = findViewById(R.id.retryButton);

        configureWebView();

        swipeRefresh.setEnabled(PULL_TO_REFRESH);
        swipeRefresh.setColorSchemeResources(R.color.colorPrimary);
        swipeRefresh.setOnChildScrollUpCallback((parent, child) -> webView.getScrollY() > 0);
        swipeRefresh.setOnRefreshListener(() -> {
            if (OFFLINE_DETECTION && !isNetworkAvailable()) {
                swipeRefresh.setRefreshing(false);
                showOfflineState();
            } else {
                webView.reload();
            }
        });

        retryButton.setOnClickListener(v -> loadInitialOrReload());

        if (BACK_NAVIGATION) {
            getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    if (webView.canGoBack()) {
                        webView.goBack();
                    } else {
                        long now = System.currentTimeMillis();
                        if (now - lastBackPressMs < 1800) {
                            finish();
                        } else {
                            lastBackPressMs = now;
                            Toast.makeText(MainActivity.this, "Press back again to exit", Toast.LENGTH_SHORT).show();
                        }
                    }
                }
            });
        }

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            loadInitialOrReload();
        }
    }

    private void applyFullscreen() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        WindowInsetsControllerCompat controller =
                new WindowInsetsControllerCompat(getWindow(), getWindow().getDecorView());
        controller.hide(WindowInsetsCompat.Type.systemBars());
        controller.setSystemBarsBehavior(
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        );
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(JAVASCRIPT_ENABLED);
        settings.setDomStorageEnabled(JAVASCRIPT_ENABLED);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setBuiltInZoomControls(false);
        settings.setSupportZoom(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(
                ALLOW_CLEARTEXT
                        ? WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                        : WebSettings.MIXED_CONTENT_NEVER_ALLOW
        );

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (!LOADING_INDICATOR) {
                    loadingProgress.setVisibility(View.GONE);
                    return;
                }
                if (newProgress >= 100) {
                    loadingProgress.setVisibility(View.GONE);
                } else {
                    loadingProgress.setVisibility(View.VISIBLE);
                    loadingProgress.setProgress(newProgress);
                }
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                offlineOverlay.setVisibility(View.GONE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                swipeRefresh.setRefreshing(false);
                if (LOADING_INDICATOR) {
                    loadingProgress.setVisibility(View.GONE);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null && request.isForMainFrame()) {
                    swipeRefresh.setRefreshing(false);
                    if (OFFLINE_DETECTION && !isNetworkAvailable()) {
                        showOfflineState();
                    }
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return false;
                String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase() : "";

                if (!"http".equals(scheme) && !"https".equals(scheme)) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (Exception ignored) {
                    }
                    return true;
                }

                if ("http".equals(scheme) && !ALLOW_CLEARTEXT) {
                    Toast.makeText(MainActivity.this, "Blocked insecure HTTP link", Toast.LENGTH_SHORT).show();
                    return true;
                }

                String host = uri.getHost() != null ? uri.getHost().toLowerCase() : "";
                boolean sameSite = isSameDomain(host, TARGET_HOST);

                if (sameSite || "in_app".equals(EXTERNAL_LINKS_MODE)) {
                    return false;
                }

                if ("block_external".equals(EXTERNAL_LINKS_MODE)) {
                    Toast.makeText(MainActivity.this, "External links are disabled", Toast.LENGTH_SHORT).show();
                    return true;
                }

                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "No browser available to open link", Toast.LENGTH_SHORT).show();
                }
                return true;
            }
        });
    }

    private boolean isSameDomain(String host, String targetHost) {
        if (host.equals(targetHost)) return true;
        String cleanHost = host.startsWith("www.") ? host.substring(4) : host;
        String cleanTarget = targetHost.startsWith("www.") ? targetHost.substring(4) : targetHost;
        return cleanHost.equals(cleanTarget) || cleanHost.endsWith("." + cleanTarget);
    }

    private void loadInitialOrReload() {
        if (OFFLINE_DETECTION && !isNetworkAvailable()) {
            showOfflineState();
            return;
        }
        offlineOverlay.setVisibility(View.GONE);
        if (webView.getUrl() == null || webView.getUrl().isEmpty()) {
            webView.loadUrl(TARGET_URL);
        } else {
            webView.reload();
        }
    }

    private void showOfflineState() {
        offlineOverlay.setVisibility(View.VISIBLE);
    }

    private boolean isNetworkAvailable() {
        ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return false;
        Network network = cm.getActiveNetwork();
        if (network == null) return false;
        NetworkCapabilities caps = cm.getNetworkCapabilities(network);
        return caps != null && (
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
        );
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }
}
`
  );

  // 9. Generate mipmap icons & splash logo
  await generateIcons(resDir, iconBuffer, config.appName, themeColor);
}

module.exports = {
  generateAndroidProject,
};
