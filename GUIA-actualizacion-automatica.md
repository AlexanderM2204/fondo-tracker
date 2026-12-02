# Actualización automática cada 10 minutos (5 minutos de configuración)

GitHub no está respetando el horario programado del workflow. Esto hace que un servicio gratuito (cron-job.org) le pida a GitHub la actualización cada 10 minutos.

## 1. Crear el token en GitHub (2 minutos)

1. Entrá a https://github.com/settings/personal-access-tokens/new
2. Completá:
   - **Token name:** `fondo-tracker cron`
   - **Expiration:** 1 año (366 days)
   - **Repository access:** *Only select repositories* → elegí **fondo-tracker**
   - **Permissions → Repository permissions → Actions:** **Read and write** (no toques nada más)
3. Tocá **Generate token** y copiá el token (empieza con `github_pat_`). GitHub lo muestra una sola vez.

Ese token solo puede lanzar o cancelar la actualización de este repo. No puede leer ni cambiar el código, ni ver los secrets.

## 2. Crear el disparador en cron-job.org (3 minutos)

1. Creá una cuenta gratis en https://console.cron-job.org/signup y entrá.
2. Tocá **Create cronjob** y completá:
   - **Title:** `Fondo tracker`
   - **URL:** `https://api.github.com/repos/AlexanderM2204/fondo-tracker/actions/workflows/update.yml/dispatches`
   - **Execution schedule:** *Every 10 minutes*
3. Abrí la pestaña **Advanced** y completá:
   - **Request method:** `POST`
   - **Headers** (uno por fila):
     - `Authorization` → `Bearer ` + el token que copiaste (con un espacio después de Bearer)
     - `Accept` → `application/vnd.github+json`
     - `X-GitHub-Api-Version` → `2022-11-28`
     - `Content-Type` → `application/json`
   - **Request body:** `{"ref":"main"}`
4. Guardá con **Create**. Después tocá **Test run**: tiene que responder **204**.

## 3. Avisarle a Claude

Cuando lo hayas hecho, avisale y va a verificar que las actualizaciones lleguen cada 10 minutos.

Si algún día querés pausarlo, desactivá el cronjob en cron-job.org. Para revocar el acceso, borrá el token en https://github.com/settings/personal-access-tokens
