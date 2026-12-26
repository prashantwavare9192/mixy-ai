const fs = require('fs');
const path = require('path');

const manifestPath = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
const mainActivityPath = path.join(
  __dirname,
  '..',
  'android',
  'app',
  'src',
  'main',
  'java',
  'com',
  'prashant',
  'mixyai',
  'MainActivity.java'
);

if (!fs.existsSync(manifestPath)) {
  throw new Error('AndroidManifest.xml not found. Run "npx cap add android" first.');
}

// 1. Patch AndroidManifest.xml with permissions & Share-to-Mixy intent filters
let manifest = fs.readFileSync(manifestPath, 'utf8');

const permissions = [
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.USE_BIOMETRIC',
  'android.permission.CAMERA',
  'android.permission.RECORD_AUDIO',
  'android.permission.READ_MEDIA_IMAGES'
];

const permLines = permissions
  .filter((p) => !manifest.includes(p))
  .map((p) => `    <uses-permission android:name="${p}" />`)
  .join('\n');

if (permLines) {
  manifest = manifest.replace('</manifest>', `${permLines}\n</manifest>`);
}

// Add Share-to-Mixy intent-filters inside MainActivity
const shareIntentFilter = `
            <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="text/plain" />
            </intent-filter>
            <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="image/*" />
            </intent-filter>`;

if (!manifest.includes('android.intent.action.SEND')) {
  manifest = manifest.replace(
    '</activity>',
    `${shareIntentFilter}\n        </activity>`
  );
}

// Ensure launchMode is singleTask so sharing reuses the active WebView
if (!manifest.includes('android:launchMode=')) {
  manifest = manifest.replace(
    'android:name=".MainActivity"',
    'android:name=".MainActivity"\n            android:launchMode="singleTask"'
  );
}

fs.writeFileSync(manifestPath, manifest, 'utf8');
console.log('Patched AndroidManifest.xml successfully.');

// 2. Patch MainActivity.java to forward shared text / images to window.onMixyShared(...)
const mainActivityJava = `package com.prashant.mixyai;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Base64;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        handleIncomingIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent);
    }

    private void handleIncomingIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) {
            return;
        }
        String type = intent.getType();
        if (type == null) return;

        try {
            JSONObject payload = new JSONObject();
            if ("text/plain".equals(type)) {
                String sharedText = intent.getStringExtra(Intent.EXTRA_TEXT);
                if (sharedText == null || sharedText.isEmpty()) return;
                payload.put("type", "text");
                payload.put("text", sharedText);
            } else if (type.startsWith("image/")) {
                Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (uri == null) return;
                InputStream is = getContentResolver().openInputStream(uri);
                if (is == null) return;
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = is.read(buf)) != -1) bos.write(buf, 0, n);
                is.close();
                String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
                payload.put("type", "image");
                payload.put("mime", type);
                payload.put("name", "shared-" + System.currentTimeMillis() + ".jpg");
                payload.put("dataUrl", "data:" + type + ";base64," + b64);
            } else {
                return;
            }

            final String js = "window.__mixyPendingShare=" + payload.toString() +
                ";if(window.onMixyShared){window.onMixyShared(window.__mixyPendingShare);window.__mixyPendingShare=null;}";

            getWindow().getDecorView().postDelayed(() -> {
                if (getBridge() != null && getBridge().getWebView() != null) {
                    WebView wv = getBridge().getWebView();
                    wv.evaluateJavascript(js, null);
                }
            }, 900);
        } catch (Exception ignored) {
        }
    }
}
`;

fs.mkdirSync(path.dirname(mainActivityPath), { recursive: true });
fs.writeFileSync(mainActivityPath, mainActivityJava, 'utf8');
console.log('Wrote MainActivity.java successfully.');
