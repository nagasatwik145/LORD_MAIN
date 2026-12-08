package com.nsk.lordai;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SecureSessionStoragePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
