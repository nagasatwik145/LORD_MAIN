# Final Fully Audited Implementation Plan — Android ID Migration & UI Integration

This final implementation plan incorporates the exhaustive project-wide audit for `com.nagasatwik145.lordai` → `com.nsk.lordai`, full website protection via runtime platform isolation, and the complete file modification manifest.

---

## 1. Comprehensive Application ID Audit (`com.nsk.lordai`)

Every occurrence of `com.nagasatwik145.lordai` across the codebase has been identified. Here is what changes and what remains unchanged:

| File Path / Reference | Action | Explanation |
| :--- | :--- | :--- |
| **`capacitor.config.ts`** | **CHANGE** | Update `appId` to `com.nsk.lordai`. |
| **`android/app/build.gradle`** | **CHANGE** | Update `namespace` and `applicationId` to `com.nsk.lordai`. |
| **`android/app/src/main/AndroidManifest.xml`** | **CHANGE** | Update OAuth callback deep-link scheme to `com.nsk.lordai`. |
| **`android/app/src/main/java/com/nagasatwik145/lordai/`** | **RENAME/MOVE** | Move folder to `android/app/src/main/java/com/nsk.lordai/`. |
| **`MainActivity.java` & `SecureSessionStoragePlugin.java`** | **CHANGE** | Update `package com.nsk.lordai;` declarations. |
| **`android/app/src/main/res/values/strings.xml`** | **CHANGE** | Update `package_name` and `custom_url_scheme` strings to `com.nsk.lordai`. |
| **`android/app/src/main/res/xml/shortcuts.xml`** | **CHANGE** | Update `targetPackage` and `targetClass` references to `com.nsk.lordai`. |
| **`src/lib/native-oauth.ts`** | **CHANGE** | Update `ANDROID_OAUTH_CALLBACK` protocol to `com.nsk.lordai://auth/callback`. |
| **`src/lib/native-oauth.test.ts`** | **CHANGE** | Update test string assertions to `com.nsk.lordai`. |
| **Web Route Components (`community.tsx`, etc.)** | **UNTOUCHED** | Remain fully intact for the website. |

---

## 2. Website Protection & Platform Isolation Proof

- **Shared File (`AppShell.tsx` / Navigation):** `AppShell.tsx` is shared source code.
- **Isolation Mechanism:** We will define two navigation sets in `app-navigation.ts`:
  - `APP_NAVIGATION`: Contains all 10+ sections (Dashboard, Chat, Memory, Command Center, Study, Calendar, Tasks, Community, Developer Lab, Games, Image Generation, Documents, Boards, etc.).
  - `ANDROID_NAVIGATION`: Restricted strictly to the 7 approved sections (Dashboard, Chat, Memory, Command Center, Study, Calendar, Tasks).
- **Runtime Check:**
  ```ts
  import { Capacitor } from "@capacitor/core";
  const navigationList = Capacitor.isNativePlatform() ? ANDROID_NAVIGATION : APP_NAVIGATION;
  ```
- **Website Guarantee:** Because `Capacitor.isNativePlatform()` returns `false` in standard web browsers, browser users receive the complete, unaltered `APP_NAVIGATION` array (all website sections), ensuring 100% functional and navigational continuity on the website.

---

## 3. Final File Modification Manifest

### Files to be Modified / Moved:
1. `capacitor.config.ts`
2. `android/app/build.gradle`
3. `android/app/src/main/AndroidManifest.xml`
4. `android/app/src/main/java/com/nagasatwik145/lordai/MainActivity.java` (move path & package declaration)
5. `android/app/src/main/java/com/nagasatwik145/lordai/SecureSessionStoragePlugin.java` (move path & package declaration)
6. `android/app/src/main/res/values/strings.xml`
7. `android/app/src/main/res/xml/shortcuts.xml`
8. `src/lib/native-oauth.ts`
9. `src/lib/native-oauth.test.ts`
10. `src/components/lord/app-navigation.ts` (define both `APP_NAVIGATION` and `ANDROID_NAVIGATION`)
11. `src/components/lord/AppShell.tsx` (use `Capacitor.isNativePlatform()` to switch navigation)

### Files That Must Remain Untouched:
- All web route components (`community.tsx`, `developer-lab.tsx`, `images.tsx`, `documents.tsx`, `boards.tsx`, etc.).
- All backend API routes (`api/chat.ts`, `api/models.ts`, etc.).
- `.env` and deployment configuration.

---
*Status: Planning-only. Zero files modified. Awaiting your explicit approval.*
