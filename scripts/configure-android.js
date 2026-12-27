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

// 2. Patch MainActivity.java with Share receiver + native offline Android TextToSpeech bridge (window.MixyTTS)
const mainActivityJava = `package com.prashant.mixyai;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.Locale;
import java.util.UUID;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity implements TextToSpeech.OnInitListener {
    private TextToSpeech tts;
    private boolean ttsReady = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        tts = new TextToSpeech(this, this);
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().addJavascriptInterface(new TtsBridge(), "MixyTTS");
        }
        handleIncomingIntent(getIntent());
    }

    @Override
    public void onInit(int status) {
        if (status == TextToSpeech.SUCCESS) {
            ttsReady = true;
            tts.setLanguage(Locale.US);
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override
                public void onStart(String utteranceId) {}

                @Override
                public void onDone(String utteranceId) {
                    runOnUiThread(() -> {
                        if (getBridge() != null && getBridge().getWebView() != null) {
                            getBridge().getWebView().evaluateJavascript(
                                "if(window.__mixyTtsDone){var fn=window.__mixyTtsDone;window.__mixyTtsDone=null;fn();}",
                                null
                            );
                        }
                    });
                }

                @Override
                public void onError(String utteranceId) {
                    onDone(utteranceId);
                }
            });
        }
    }

    private class TtsBridge {
        @JavascriptInterface
        public void speak(String text, String lang, double rate, double pitch) {
            if (!ttsReady || tts == null || text == null) return;
            try {
                if (lang != null && !lang.isEmpty()) {
                    String[] parts = lang.replace('_', '-').split("-");
                    Locale loc = parts.length >= 2 ? new Locale(parts[0], parts[1]) : new Locale(parts[0]);
                    tts.setLanguage(loc);
                }
                tts.setSpeechRate((float) Math.max(0.5, Math.min(2.0, rate)));
                tts.setPitch((float) Math.max(0.5, Math.min(2.0, pitch)));
                Bundle params = new Bundle();
                String id = UUID.randomUUID().toString();
                tts.speak(text, TextToSpeech.QUEUE_FLUSH, params, id);
            } catch (Exception ignored) {
            }
        }

        @JavascriptInterface
        public void stop() {
            if (tts != null) {
                try { tts.stop(); } catch (Exception ignored) {}
            }
        }
    }

    @Override
    public void onDestroy() {
        if (tts != null) {
            try {
                tts.stop();
                tts.shutdown();
            } catch (Exception ignored) {}
        }
        super.onDestroy();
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
console.log('Wrote MainActivity.java with native MixyTTS bridge successfully.');
