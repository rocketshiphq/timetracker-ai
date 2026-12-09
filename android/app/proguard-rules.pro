# kotlinx.serialization ships consumer rules. Keep our serializable models and the Tink/Security-crypto classes
# that are loaded reflectively by EncryptedSharedPreferences.
-keepclassmembers class app.timetracker.data.** { *** Companion; }
-keepattributes *Annotation*, InnerClasses
-dontwarn com.google.errorprone.annotations.**
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
