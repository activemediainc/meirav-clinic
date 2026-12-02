# הקליניקה של מירב

אפליקציה לניהול לקוחות, פגישות ותשלומים. ניתנת להתקנה בטלפון ובמחשב (PWA).

- `app/index.html`: האפליקציה (קובץ אחד).
- `pwa/`: הופך את האפליקציה לאתר שאפשר להתקין (manifest, אייקונים, עבודה בלי אינטרנט). `python3 pwa/build.py` בונה את `pwa/site/`.
- `integrations/`: יומן גוגל וזום.

**המאגר מכיל קוד בלבד. אין להעלות אליו נתוני לקוחות, גיבויים או סיסמאות.**

## כניסה מהירה (Face ID / טביעת אצבע / מפתח גישה)

כשהחיבור לגוגל פג (כל שעה), מירב פותחת את האפליקציה עם זיהוי פנים במקום להתחבר מחדש. זה עובד דרך ה-Worker שב-`integrations/zoom-function/worker.js`, ונדלק רק אחרי ההגדרה הזו (פעם אחת):

1. Google Cloud Console > Clients > ה-Client של האפליקציה: להוסיף ל-Authorized redirect URIs את `https://merav-zoom.barkai-roy.workers.dev/auth/callback`, ולהעתיק את ה-Client secret.
2. Google Auth Platform > Audience: להעביר את האפליקציה מ-Testing ל-In production. במצב Testing גוגל מנתקת את החיבור כל 7 ימים.
3. ב-Worker: לעדכן את הקוד, ולהוסיף את הסודות `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `VAULT_KEY` (מחרוזת אקראית ארוכה, למשל `openssl rand -base64 32`) ו-`APP_URL` = `https://activemediainc.github.io/meirav-clinic/`.

אחרי ההתחברות הבאה לגוגל האפליקציה תציע להפעיל כניסה מהירה (אפשר גם מההגדרות).
