"""
Genera la demanda horaria continua de 24 horas (00:00 -> 24:00) en sumo_sim/talca_demanda.trips.xml.

Escala temporal:
  - 60 s de simulación física SUMO = 1 hora del día (1.440 s = 24 horas completas).
  - Mantiene el 100% del tráfico estrictamente dentro del radio Cruce Varoli,
    Subida/Bajada Av. San Miguel, Eje Av. 8 Sur, Ruta 5 Sur y Circunvalación 30 Oriente
    (cero tráfico hacia el Centro ni sector Hospital).
  - Modula cada corredor hora a hora con asimetría direccional realista:
      * 00:00 - 05:30: madrugada tranquila
      * 07:00 - 09:00: punta mañana (mayor peso en bajada San Miguel / 8 Sur hacia Varoli y Ruta 5)
      * 09:00 - 12:30: valle mañana
      * 12:30 - 14:30: repunte mediodía / colegios
      * 17:00 - 19:30: punta tarde (mayor congestión del día en subida Av. San Miguel, Varoli y 8 Sur)
      * 20:00 - 24:00: descenso nocturno
"""

from __future__ import annotations

from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
OUT_FILE = BASE_DIR / "sumo_sim" / "talca_demanda.trips.xml"

# (id_base, vType, from_edge, to_edge, base_vph, departLane, dir_group)
# dir_group: 'subida' (más cargada en punta tarde), 'bajada' (más cargada en punta mañana), 'troncal' (ambas puntas)
BASE_FLOWS = [
    # 1. SUBIDA AVENIDA SAN MIGUEL
    ("subida_varoli_sanmiguel_a", "auto", "435382033#0", "843628594#6", 640, "best", "subida"),
    ("subida_varoli_sanmiguel_b", "auto", "853321720#0", "843628594#6", 460, "best", "subida"),
    ("subida_varoli_bus", "bus_talca", "435382033#0", "843628594#6", 65, "best", "subida"),
    ("subida_varoli_camion", "camion", "435382033#0", "843628594#6", 80, "0", "troncal"),
    ("subida_varoli_30ote", "auto", "853321720#0", "62207404#7", 260, "best", "subida"),
    # 2. BAJADA AVENIDA SAN MIGUEL
    ("bajada_sanmiguel_varoli", "auto", "1071763314#0", "479144477#3", 820, "best", "bajada"),
    ("bajada_sanmiguel_bus", "bus_talca", "1071763314#0", "479144477#3", 70, "best", "bajada"),
    ("bajada_sanmiguel_r5s", "auto", "1071763314#0", "478951511", 340, "best", "bajada"),
    ("bajada_sanmiguel_r5n", "auto", "1071763314#0", "924062681", 310, "best", "bajada"),
    ("bajada_sanmiguel_camion", "camion", "1071763314#0", "478951511", 75, "0", "troncal"),
    ("bajada_sanmiguel_8sur", "auto", "1071763314#0", "565211465#3", 220, "best", "bajada"),
    # 3. EJE AVENIDA 8 SUR
    ("ocho_sur_pe_auto", "auto", "435373784#1", "1072188238#5", 560, "best", "subida"),
    ("ocho_sur_pe_sanmiguel", "auto", "435373784#1", "843628594#6", 360, "best", "subida"),
    ("ocho_sur_pe_bus", "bus_talca", "435373784#1", "1072188238#5", 48, "best", "subida"),
    ("ocho_sur_ep_auto", "auto", "110584513#0", "565211465#3", 580, "best", "bajada"),
    ("ocho_sur_ep_varoli", "auto", "110584513#0", "479144477#3", 220, "best", "bajada"),
    ("ocho_sur_ep_bus", "bus_talca", "110584513#0", "565211465#3", 45, "best", "bajada"),
    # 4. RUTA 5 SUR Y ACCESOS A VAROLI / 8 SUR
    ("r5_ns_auto", "auto", "566864306", "478951511", 1200, "best", "troncal"),
    ("r5_ns_camion", "camion", "566864306", "478951511", 240, "0", "troncal"),
    ("r5_sn_auto", "auto", "702013914", "924062681", 1150, "best", "troncal"),
    ("r5_sn_camion", "camion", "702013914", "924062681", 220, "0", "troncal"),
    ("r5n_a_sanmiguel", "auto", "566864306", "843628594#6", 400, "best", "subida"),
    ("r5n_a_varoli_w", "auto", "566864306", "479144477#3", 260, "best", "bajada"),
    ("r5s_a_8sur_w", "auto", "702013914", "565211465#3", 360, "best", "bajada"),
    ("r5s_a_sanmiguel", "auto", "702013914", "843628594#6", 380, "best", "subida"),
    # 5. CIRCUNVALACIÓN 30 ORIENTE
    ("circ30_sn", "auto", "486626329#1", "62207404#7", 420, "best", "subida"),
    ("circ30_ns", "auto", "976219854#0", "-486626329#1", 380, "best", "bajada"),
]

# Factores horarios (hora 00..23) calibrados a la capacidad física de la red en SUMO
# para reproducir madrugadas tranquilas, punta mañana (07:30-09:00) con drenaje en valle (10:00-12:00),
# repunte mediodía (12:30-14:00), peak máximo real en punta tarde (17:00-19:30) y drenaje nocturno (20:00-24:00).
HOURLY_FACTORS = {
    "troncal": [
        0.10, 0.07, 0.06, 0.06, 0.08, 0.18,  # 00:00 - 05:59 (madrugada tranquila)
        0.48, 0.92, 0.96, 0.34, 0.28, 0.34,  # 06:00 - 11:59 (punta mañana + drenaje valle)
        0.62, 0.56, 0.30, 0.34, 0.78, 1.24,  # 12:00 - 17:59 (mediodía + subida hacia punta tarde)
        1.32, 0.42, 0.16, 0.10, 0.08, 0.06,  # 18:00 - 23:59 (peak máximo 18h + drenaje nocturno)
    ],
    "bajada": [
        0.08, 0.06, 0.05, 0.05, 0.08, 0.18,  # 00:00 - 05:59
        0.54, 1.08, 1.12, 0.32, 0.26, 0.32,  # 06:00 - 11:59 (punta mañana fuerte en bajada)
        0.64, 0.58, 0.28, 0.32, 0.72, 1.12,  # 12:00 - 17:59
        1.18, 0.38, 0.14, 0.09, 0.07, 0.05,  # 18:00 - 23:59
    ],
    "subida": [
        0.08, 0.06, 0.05, 0.05, 0.07, 0.14,  # 00:00 - 05:59
        0.40, 0.84, 0.88, 0.32, 0.26, 0.34,  # 06:00 - 11:59
        0.62, 0.58, 0.30, 0.36, 0.88, 1.42,  # 12:00 - 17:59 (punta tarde más intensa en subida)
        1.52, 0.44, 0.16, 0.10, 0.07, 0.05,  # 18:00 - 23:59
    ],
}


def main() -> None:
    lines = [
        '<routes xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://sumo.dlr.de/xsd/routes_file.xsd">',
        '    <!-- Clases reales de vehículos (largo, aceleración e inercia físicas) -->',
        '    <vType id="auto" vClass="passenger" length="4.5" maxSpeed="27.78" accel="2.6" decel="4.5" sigma="0.5" color="30,41,59"/>',
        '    <vType id="bus_talca" vClass="bus" length="10.8" maxSpeed="16.67" accel="1.3" decel="3.5" sigma="0.4" personCapacity="42" color="220,38,38"/>',
        '    <vType id="camion" vClass="truck" length="13.5" maxSpeed="22.22" accel="1.0" decel="3.2" sigma="0.5" color="180,83,9"/>',
        '',
        '    <!-- ========================================================================= -->',
        '    <!-- DEMANDA CONTINUA DE 24 HORAS (00:00 -> 24:00, 60 s SUMO = 1 hora real)    -->',
        '    <!-- Estrictamente enfocada en Cruce Varoli, Av. San Miguel, 8 Sur, R5 y 30O.  -->',
        '    <!-- ========================================================================= -->',
    ]

    # Generar bloques ordenados cronológicamente por hora (00..23)
    flow_count = 0
    for hour in range(24):
        begin_s = hour * 60
        end_s = (hour + 1) * 60
        lines.append(f"    <!-- Franja {hour:02d}:00 - {hour + 1:02d}:00 hrs (t={begin_s}s..{end_s}s) -->")
        for fid, vtype, frm, to, base_vph, dlane, dgroup in BASE_FLOWS:
            factor = HOURLY_FACTORS[dgroup][hour]
            # Buses circulan con menor frecuencia en madrugada (00:00 - 05:59)
            if vtype == "bus_talca" and hour < 6:
                factor *= 0.35
            vph = max(0, int(round(base_vph * factor)))
            if vph < 12:
                continue
            lines.append(
                f'    <flow id="{fid}_h{hour:02d}" type="{vtype}" from="{frm}" to="{to}" '
                f'begin="{begin_s}" end="{end_s}" vehsPerHour="{vph}" departLane="{dlane}" departSpeed="max"/>'
            )
            flow_count += 1

    lines.append("</routes>")
    OUT_FILE.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"Generado {OUT_FILE} con {flow_count} flujos horarios (00:00 -> 24:00, 1440s).")


if __name__ == "__main__":
    main()
