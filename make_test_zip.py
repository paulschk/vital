"""Fabrique une archive au format documenté de Sleep as Android, pour tester l'import."""
import csv
import io
import zipfile

HEADER = ["Id", "Tz", "From", "To", "Sched", "Hours", "Rating", "Comment", "Framerate",
          "Snore", "Noise", "Cycles", "DeepSleep", "LenAdjust", "Geo", "7:00", "7:30"]

ROWS = [
    ["1701400000000", "Europe/Paris", "01. 12. 2023 23:10", "02. 12. 2023 7:05",
     "02. 12. 2023 7:00", "7.500", "4.0", "Nuit calme #sport #cold", "10000",
     "120", "0.031", "5", "0.220", "-25", "",
     "DEEP_START-1701402600000", "DEEP_END-1701403200000", "LIGHT_START-1701403200000",
     "REM_START-1701413000000", "REM_END-1701414800000",
     "HR-1701402900000-54", "SPO2-1701405000000-97"],
    ["0.02", "0.01"],  # ligne d'activimétrie, doit être ignorée
    ["1659000000000", "Europe/Paris", "28. 07. 2022 23:00", "29. 06. 2022 6:20",
     "29. 07. 2022 7:00", "7.000", "3.5", "Chaud #hot", "10000",
          "-1", "-1.0", "4", "0.210", "-1.0", "",
     "DEEP_START-1659050000000", "REM_START-1659010000000"],
]

buf = io.StringIO()
writer = csv.writer(buf, quoting=csv.QUOTE_ALL)
writer.writerow(HEADER)
for row in ROWS:
    writer.writerow(row)

with zipfile.ZipFile("/home/hermes/saa-test.zip", "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("sleep-export.csv", buf.getvalue())
    zf.writestr("alarms.json", "[]")
    zf.writestr("prefs.xml", "<map/>")

print("archive écrite : /home/hermes/saa-test.zip")
