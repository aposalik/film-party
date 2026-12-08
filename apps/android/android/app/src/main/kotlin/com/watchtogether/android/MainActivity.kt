package com.watchtogether.android

import android.content.Intent
import io.flutter.embedding.android.FlutterActivity

class MainActivity : FlutterActivity() {
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.dataString?.startsWith("watchtogether://") == true) {
            // Recreate the Flutter entrypoint so PlatformDispatcher receives the
            // new route without retaining the previous invite credential.
            finish()
            startActivity(intent)
            overridePendingTransition(0, 0)
        }
    }
}
