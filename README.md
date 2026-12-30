# Reverb Studio (`v2.0.0`)

Extensión de Chrome (Manifest V3) que añade reverberación de estudio en tiempo real al audio de cualquier pestaña mediante **Web Audio API** (`tabCapture` + documento `offscreen`).

## Características

- **Motor DSP estéreo sintético**: respuesta al impulso con reflexiones tempranas asimétricas y cola difusa decorrelacionada con amortiguación progresiva de agudos, normalizada por norma L2 por canal para mantener un volumen consistente entre `0.3 s` y `8.0 s` sin saturar.
- **Doble convolver con crossfade sin clics**: ajusta el tiempo de decaimiento (Espacio) suavemente durante la reproducción.
- **Mezcla equal-power Dry/Wet**: transición equilibrada entre señal seca y reverberada.
- **Filtros y dinámica**: filtro pasa-altos en `120 Hz` en la ruta húmeda, filtro pasa-bajos controlado por **Brillo** (`800 Hz`–`16 kHz`), **Pre-Delay** (`0`–`120 ms`) y limitador de picos de seguridad después de la ganancia maestra.
- **Visualizador de espectro**: analizador de 24 bandas en tiempo real en el popup.
- **Comparación A/B (`Solo seco`)**: permite alternar rápidamente entre la señal original y el efecto.
- **Persistencia por dominio y multipestaña**: recuerda los ajustes por sitio y permite detener todas las sesiones activas desde el popup.
- **Atajo global**: `Alt+Shift+R` para activar o desactivar la reverberación en la pestaña actual.

## Presets incluidos

| Preset | Mezcla | Espacio | Brillo | Pre-Delay | Volumen |
| --- | :---: | :---: | :---: | :---: | :---: |
| Habitación (`room`) | 20% | 0.7 s | 68% | 8 ms | 100% |
| Estudio (`studio`, por defecto) | 28% | 1.3 s | 68% | 15 ms | 100% |
| Concierto (`hall`) | 38% | 2.5 s | 56% | 26 ms | 100% |
| Catedral (`cathedral`) | 48% | 4.4 s | 46% | 40 ms | 100% |
| Etéreo (`ethereal`) | 58% | 4.0 s | 38% | 24 ms | 100% |

## Instalación en Chrome

1. Clona o descarga este repositorio.
2. Abre `chrome://extensions` en Google Chrome.
3. Activa el **Modo de desarrollador** (esquina superior derecha).
4. Haz clic en **Cargar descomprimida** y selecciona la carpeta del proyecto.
5. Fija **Reverb Studio** en la barra de extensiones y pulsa el botón de encendido (o usa `Alt+Shift+R`) en cualquier pestaña con audio.

> Chrome no permite capturar audio en páginas internas del navegador (`chrome://`, `chrome-extension://`, `edge://`, Chrome Web Store, etc.).

## Estructura del proyecto

- `manifest.json`: configuración Manifest V3, permisos (`tabCapture`, `offscreen`, `storage`, `activeTab`, `tabs`) y atajo `toggle-reverb`.
- `background.js`: service worker que gestiona el documento offscreen, sesiones activas, badges, persistencia en `chrome.storage.local` y atajo global.
- `offscreen.html` / `offscreen.js`: captura de audio de pestaña vía `getUserMedia` y canal de datos para el visualizador.
- `reverb-engine.js`: generación de respuestas al impulso y clase `TabReverbSession` con el grafo de audio Web Audio API.
- `presets.js`: presets, valores por defecto, saneamiento de parámetros y utilidades de dominio/URL.
- `popup.html` / `popup.css` / `popup.js`: interfaz del popup, visualizador de espectro, botones de presets y sliders en tiempo real.
- `icons/`: iconos de la extensión (`16`, `48` y `128` px).
