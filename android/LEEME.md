# Bainas para Android (TWA)

Proyecto generado con Bubblewrap (`@bubblewrap/core` 1.28) a partir de `manifest.json`.
Abre https://app.bainas.app dentro de Chrome a pantalla completa. Paquete: `app.bainas.twa` (no se puede cambiar después de subirlo a Play).

## Compilar una versión nueva

1. Sube `appVersionCode` y `appVersionName` en `twa-manifest.json` y `versionCode` / `versionName` en `app/build.gradle`.
2. Copia `bainas-upload.keystore` a esta carpeta (nunca se sube al repo).
3. `npx @bubblewrap/cli build` (o `./gradlew bundleRelease` y firmar con `jarsigner`).

La app solo se ve sin barra de navegador si `/.well-known/assetlinks.json` (servido por `worker.js`) tiene las huellas de la llave de subida y de la Firma de apps de Google Play.
