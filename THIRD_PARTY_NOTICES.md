# Third-party notices

| Component | Use | License |
| --- | --- | --- |
| [IBM Plex Mono](https://github.com/IBM/plex) | Bundled web font (`web/fonts/ibm-plex-mono-*`) | [SIL Open Font License 1.1](web/fonts/OFL-ibmplexmono.txt) |
| [Open Sans](https://github.com/googlefonts/opensans) | Bundled web font (`web/fonts/open-sans-*`) | [SIL Open Font License 1.1](web/fonts/OFL-opensans.txt) |
| [Spectral](https://github.com/productiontype/Spectral) | Bundled web font (`web/fonts/spectral-*`) | [SIL Open Font License 1.1](web/fonts/OFL-spectral.txt) |
| [Gradle Wrapper](https://github.com/gradle/gradle) | `android/gradlew` and `android/gradle/wrapper/gradle-wrapper.jar` | [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| [rea](https://github.com/morluto/rea) | Reverse-engineering toolkit used while studying Toggl Track's public API behaviour during development. It is not included in this distribution and no part of the apps depends on it. | MIT (notice below) |

Time Tracker also uses dependencies resolved by Swift Package Manager (Sparkle, MIT), npm (Electron,
electron-builder and electron-updater, MIT), Gradle (AndroidX, Kotlin, OkHttp and others, Apache 2.0) and pip
(FastAPI and others; see `backend/requirements.txt`). Those dependencies are downloaded at build time and keep
their upstream licenses. A packaged Windows build includes Electron's `LICENSE` and `LICENSES.chromium.html`.

## rea

```
MIT License

Copyright (c) 2026 morluto

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
