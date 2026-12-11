import java.util.Properties

plugins {
    id("com.android.application")
}

// ---------------------------------------------------------------------------
// Version: package.json at the repo root is the single source of truth (the
// desktop app and the phone companion ship with the same version number).
// versionCode = major*10000 + minor*100 + patch, so minor/patch stay < 100.
// `node scripts/version.mjs check` (CI) fails if anything disagrees.
// ---------------------------------------------------------------------------
val packageJson = rootProject.file("../package.json").readText()
val appVersion = Regex(""""version"\s*:\s*"(\d+)\.(\d+)\.(\d+)"""").find(packageJson)
    ?: throw GradleException("No X.Y.Z \"version\" found in ../package.json")
val (versionMajor, versionMinor, versionPatch) = appVersion.destructured
require(versionMinor.toInt() < 100 && versionPatch.toInt() < 100) {
    "Version $versionMajor.$versionMinor.$versionPatch: minor and patch must stay below 100"
}
val appVersionName = "$versionMajor.$versionMinor.$versionPatch"
val appVersionCode = versionMajor.toInt() * 10000 + versionMinor.toInt() * 100 + versionPatch.toInt()

// ---------------------------------------------------------------------------
// Release signing. The keystore and its passwords are NEVER committed.
// Provide them either as environment variables (CI secrets map onto these):
//   AVC_ANDROID_KEYSTORE            path to the .jks/.keystore file
//   AVC_ANDROID_KEYSTORE_PASSWORD   keystore password
//   AVC_ANDROID_KEY_ALIAS           key alias
//   AVC_ANDROID_KEY_PASSWORD        key password
// or in android/keystore.properties (git-ignored), same keys without the
// AVC_ANDROID_ prefix lower-cased: keystore, keystorePassword, keyAlias,
// keyPassword. Environment variables win over the file.
//
// With none of them set, assembleRelease still works but produces an UNSIGNED
// APK (app-release-unsigned.apk) and prints a warning: fine for a quick test,
// useless for upgrading an installed signed/debug build (Android refuses a
// different signature; uninstalling loses the app's data). With only some of
// them set the build fails, so a typo can never silently ship unsigned.
// See android/README.md "Signed release build".
// ---------------------------------------------------------------------------
val keystoreProps = Properties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
fun signingValue(envName: String, propName: String): String? =
    System.getenv(envName)?.takeIf { it.isNotBlank() }
        ?: keystoreProps.getProperty(propName)?.takeIf { it.isNotBlank() }

val releaseKeystore = signingValue("AVC_ANDROID_KEYSTORE", "keystore")
val releaseKeystorePassword = signingValue("AVC_ANDROID_KEYSTORE_PASSWORD", "keystorePassword")
val releaseKeyAlias = signingValue("AVC_ANDROID_KEY_ALIAS", "keyAlias")
val releaseKeyPassword = signingValue("AVC_ANDROID_KEY_PASSWORD", "keyPassword")
val signingValues = mapOf(
    "AVC_ANDROID_KEYSTORE" to releaseKeystore,
    "AVC_ANDROID_KEYSTORE_PASSWORD" to releaseKeystorePassword,
    "AVC_ANDROID_KEY_ALIAS" to releaseKeyAlias,
    "AVC_ANDROID_KEY_PASSWORD" to releaseKeyPassword,
)
val hasReleaseSigning = signingValues.values.all { it != null }
if (!hasReleaseSigning && signingValues.values.any { it != null }) {
    val missing = signingValues.filterValues { it == null }.keys.joinToString(", ")
    throw GradleException(
        "Partial Android release signing config: missing $missing. " +
            "Set all four AVC_ANDROID_* variables (or android/keystore.properties), or none for an unsigned build."
    )
}
if (hasReleaseSigning && !file(releaseKeystore!!).exists()) {
    throw GradleException("AVC_ANDROID_KEYSTORE points at a missing file: $releaseKeystore")
}
if (!hasReleaseSigning) {
    logger.warn(
        "WARNING: no Android release keystore configured " +
            "(AVC_ANDROID_KEYSTORE etc. unset): assembleRelease will produce an UNSIGNED APK " +
            "that cannot upgrade an installed build. See android/README.md."
    )
}

// Dependency locking is opt-in until a lockfile has been generated and
// committed on a machine with the Android SDK: run
//   ./gradlew :app:dependencies --write-locks -PavcLockDependencies=true
// commit android/app/gradle.lockfile, then drop the property check so every
// build (and CI) resolves exactly the locked versions. Same for
// `gradle --write-verification-metadata sha256` -> gradle/verification-metadata.xml.
if (providers.gradleProperty("avcLockDependencies").orNull == "true") {
    dependencyLocking { lockAllConfigurations() }
}

android {
    namespace = "com.house.avcourier.companion"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.house.avcourier.companion"
        minSdk = 26
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersionName
        // Phones only (the picture readers' native code is large): no x86 emulator builds.
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a") }
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(releaseKeystore!!)
                storePassword = releaseKeystorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
                // Modern schemes; v1 (JAR) signing is not needed at minSdk 26.
                enableV1Signing = false
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        release {
            // R8/minify stays off until it has been tested on a real phone:
            // ML Kit / Tesseract / OkHttp reflection is easy to break silently,
            // and a broken release APK is worse than a larger one.
            isMinifyEnabled = false
            isShrinkResources = false
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
        debug {
            // No applicationId suffix: it would change the pairing/notification
            // identity vs the installed app. Debug is signed with the machine's
            // debug key and cannot upgrade a release-signed install (or vice versa).
            isMinifyEnabled = false
        }
    }

    lint {
        abortOnError = true
        checkReleaseBuilds = true
        htmlReport = true
        xmlReport = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.8.0")
    implementation("com.google.android.material:material:1.14.0")
    implementation("androidx.work:work-runtime-ktx:2.12.0")
    implementation("androidx.security:security-crypto:1.1.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.squareup.okhttp3:okhttp-sse:4.12.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    // Reading words in pictures, on the phone, offline: Tesseract for Gujarati and English (its
    // language files are in assets/tessdata), ML Kit for Hindi.
    implementation("cz.adaptech.tesseract4android:tesseract4android:4.8.0")
    implementation("com.google.mlkit:text-recognition-devanagari:16.0.1")

    testImplementation("junit:junit:4.13.2")
    // The real org.json for tests (Android's own is only a stub on the JVM).
    testImplementation("org.json:json:20240303")
}
