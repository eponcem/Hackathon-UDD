# Gemelo Digital de Movilidad Urbana — Talca (Cruce Varoli · Subida Av. San Miguel · 8 Sur)

**Hackathon UDD 26 · Track 02: Digital Twins para la Movilidad Urbana (Patagónica)**

> **Desafío:** *¿Cómo reducirías la congestión en la subida de Av. San Miguel y Cruce Varoli sin trasladar el taco hacia Avenida 8 Sur ni colapsar las calles aledañas? Pruébalo con un gemelo digital.*

---

## 1. Arquitectura Universal y Pilares del Proyecto

Toda la plataforma (servidor, exportador SUMO, plantilla TraCI e interfaz web) es **universal y agnóstica al territorio**: lee coordenadas, cámaras, polígonos de monitoreo, configuración horaria de 24h y rutas desde `config/city_profile.json`.

1. **Perfil Territorial Universal (`config/city_profile.json` + `sim/config_loader.py`):**
   - Configurado actualmente para **Talca, Región del Maule** (Cruce Varoli, Subida Av. San Miguel, Eje 8 Sur, Ruta 5 Sur y Circunvalación 30 Oriente; sin tráfico hacia el Centro ni el Hospital).
2. **Simulación Continua de 24 Horas + Detección Automática del Máximo del Día (`sumo_sim/`):**
   - **994 vías reales** y **47 semáforos reales** capturados el **05/12/2026** (`talca_varoli.osm`, `talca_actual.net.xml`).
   - **4 apartados sincronizados sobre el mismo día de 24 horas (`00:00` – `24:00`):**
     - `diario_sin_algoritmo`: Día completo de 24 horas (`00:00 - 24:00 hrs`) sin algoritmo.
     - `maximo_sin_algoritmo`: Tramo de mayor congestión **detectado y extraído automáticamente** dentro de esas mismas 24 horas sin algoritmo.
     - `diario_con_algoritmo`: Mismo día completo de 24 horas reservado para el algoritmo del equipo.
     - `maximo_con_algoritmo`: Tramo de mayor congestión **detectado y extraído automáticamente** dentro del día de 24 horas con el algoritmo del equipo.
3. **Plataforma Web Ordenada (`server.py` + `frontend/`):**
   - **Inicio:** Resumen del proyecto, fecha de captura, peak detectado y estado de los 4 apartados.
   - **Mapa:** Visor comparativo 60 FPS sincronizado, línea de tiempo interactiva de 24 horas con franja roja en el peak detectado, detección visual del punto con más tráfico y encuadres dinámicos.
   - **Estadísticas:** Curva horaria 24h (`00:00–24:00`), tabla consolidada de los 4 apartados, normativa Croma y **exportación a Excel (`.xls`), CSV y PDF**.
   - **Soporte:** Orden exacto de scripts, preguntas frecuentes y diagnóstico en vivo.
4. **Marco Normativo vía Croma API (`sim/croma_client.py`):**
   - Leyes vigentes cacheadas (`data/croma_talca_cache.json`, 0 créditos en recarga) aplicables a **Survías Maule–Ñuble S.A. (Ruta 5 Talca–Chillán)**, DGC-MOP y UOCT Maule.

---

## 2. Orden exacto de los scripts

1. **`exportar_sumo_a_web.bat`** *(Solo si cambia la red o la demanda)* — Simula el día completo de 24h sin algoritmo y extrae automáticamente su momento de máximo tráfico (`diario_sin_algoritmo` + `maximo_sin_algoritmo`).
2. **`iniciar_visor_web.bat`** *(Para abrir la web)* — Inicia `server.py` y abre **http://127.0.0.1:8000/**.
3. **`python sumo_sim/plantilla_algoritmo_equipo.py`** *(Cuando el equipo tenga su algoritmo)* — Ejecuta una sola corrida de 24 horas con su algoritmo en TraCI y genera automáticamente tanto `diario_con_algoritmo` (24h) como `maximo_con_algoritmo` (el momento peak detectado de ese día).
4. **`iniciar_sumo_talca.bat`** *(Opcional)* — Abre SUMO-GUI en escritorio centrado en Cruce Varoli.
