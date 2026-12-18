import groovy.json.JsonSlurper
import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// Release signing: ~/.timetracker-android/keystore.properties (or the file named by TT_KEYSTORE_PROPERTIES),
// with the same keys also accepted as Gradle properties / ORG_GRADLE_PROJECT_* env vars. See docs/SIGNING_KEYSTORE.md.
val signingProps = Properties().apply {
    val path = System.getenv("TT_KEYSTORE_PROPERTIES")
        ?: "${System.getProperty("user.home")}/.timetracker-android/keystore.properties"
    val f = file(path)
    if (f.isFile) f.inputStream().use { load(it) }
}
fun signing(name: String): String? =
    (project.findProperty("RELEASE_$name") as String?) ?: signingProps.getProperty(name)

// Organization configuration: the file named by TT_ORGANIZATION_FILE, else <repo root>/organization.json.
// When absent (public checkout) neutral defaults apply and the user types the server URL in the app.
@Suppress("UNCHECKED_CAST")
val org: Map<String, Any?> = run {
    val f = System.getenv("TT_ORGANIZATION_FILE")?.let { File(it) } ?: rootProject.file("../organization.json")
    if (f.isFile) JsonSlurper().parse(f) as Map<String, Any?> else emptyMap()
}
fun orgString(value: Any?, default: String): String = (value as? String)?.takeIf { it.isNotBlank() } ?: default
fun bcString(s: String) = "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
@Suppress("UNCHECKED_CAST")
val orgAppId = orgString((org["android"] as? Map<String, Any?>)?.get("applicationId"), "com.example.timetracker")

val releaseStoreFile = signing("STORE_FILE")?.let { file(it) }
val hasReleaseKeystore = releaseStoreFile?.isFile == true
val requireReleaseSigning = (project.findProperty("REQUIRE_RELEASE_SIGNING") as String?) == "true"

android {
    namespace = "app.timetracker"
    compileSdk = 36

    defaultConfig {
        applicationId = orgAppId
        minSdk = 26
        targetSdk = 36
        versionCode = 3
        versionName = "1.0.2"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        buildConfigField("String", "DEFAULT_API_BASE", bcString(orgString(org["apiBaseURL"], "")))
        buildConfigField("String", "WEB_BASE", bcString(orgString(org["webBaseURL"], "")))
        buildConfigField("String", "ORGANIZATION_NAME", bcString(orgString(org["organizationName"], "Time Tracker")))
    }

    signingConfigs {
        create("release") {
            if (hasReleaseKeystore) {
                storeFile = releaseStoreFile
                storePassword = signing("STORE_PASSWORD")
                keyAlias = signing("KEY_ALIAS")
                keyPassword = signing("KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (hasReleaseKeystore) {
                signingConfig = signingConfigs.getByName("release")
            } else {
                if (requireReleaseSigning) throw GradleException("REQUIRE_RELEASE_SIGNING=true but no release keystore found")
                // Local compile-proof only; never distribute an APK signed this way.
                signingConfig = signingConfigs.getByName("debug")
            }
        }
        debug { versionNameSuffix = "-debug" }
    }

    buildFeatures { compose = true; buildConfig = true }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
    packaging { resources.excludes += "/META-INF/{AL2.0,LGPL2.1}" }
    testOptions { unitTests.isReturnDefaultValues = true }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons.extended)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.datastore.preferences)
    implementation(libs.androidx.security.crypto)
    implementation(libs.androidx.work.runtime.ktx)
    implementation(libs.androidx.glance.appwidget)
    implementation(libs.androidx.glance.material3)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.okhttp)
    debugImplementation(libs.androidx.compose.ui.tooling)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.espresso.core)
}
