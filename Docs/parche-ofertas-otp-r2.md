# Corrección de ofertas y registro OTP obligatorio — R2

La nueva oferta comienza con el importe vacío. El alta OTP obligatoria se comprueba en el servidor y la interfaz, y conserva la misma clave pendiente al recargar o abrir otra pestaña. Las escrituras concurrentes no pueden revertir una activación, y el cliente recupera un CSRF vencido sin repetir operaciones de resultado incierto.

Para la actualización inmediata del contenedor `showdeal-api` desde PuTTY, con los archivos en `/home/carlos.valderrama165/4/archivos`, usa [el instructivo único con ejemplos visuales](INSTRUCTIVO_PUTTY_SHOWDEAL.html). Muestra las salidas para continuar o detenerse, con una imagen ilustrativa incorporada que se ve sin Internet. Este procedimiento conserva el contenedor actual y no crea una nueva imagen.

El paquete manual está en [deployment/ShowDeal_parche_ofertas_OTP_2026-12-16_R2](../deployment/ShowDeal_parche_ofertas_OTP_2026-12-16_R2/). Contiene los 12 archivos revisados, sus destinos y comandos Linux individuales, SHA-256, verificador de versiones, respaldo, activación del servicio existente y vuelta atrás. Conserva la identidad del proyecto Compose y su configuración. Los anexos cubren montajes de código y persistencia de la clave de cifrado OTP.

La base del parche es `a065e6ba4603043f69de027829fe1e6d8cfe2043`. El código bajo `App/` coincide byte a byte con los 12 archivos del paquete R2. Los resultados y límites están en [REVISION_Y_VALIDACION.txt](../deployment/ShowDeal_parche_ofertas_OTP_2026-12-16_R2/REVISION_Y_VALIDACION.txt).

## Validación

- Revisión previa sobre la copia de trabajo: 291 pruebas aprobadas.
- Base limpia más los 12 archivos: 290 aprobadas; un caso HSTS ajeno al parche se omitió expresamente.
- PostgreSQL 17 y Prisma 6.19.3 reales, aislados y con datos ficticios: 14/14 casos de persistencia y concurrencia OTP aprobados. El hash del servicio probado figura en la evidencia.
- El commit incorpora los cuatro casos pertinentes de perfil/cookies/OTP como `auth.otp-profile.test.js`. El caso local que exigía HSTS por defecto no se incorpora: depende de un cambio de `app.js` ajeno a R2.
- Los tests de CSRF, formularios, permisos y negocio verifican respuestas y escrituras concretas con datos controlados. `jest.setup.js` conserva metadatos y tipos reales de Prisma al simular su cliente; el bloqueo de cuentas usa el mock de escritura condicional correspondiente.
- Se conserva la exclusión del ensayo externo `e2e.critical-flows.test.js` y de `performance.test.js` en la revisión aislada.

## Comprobación del conjunto preparado para Git

Se exportó el árbol preparado desde el índice a una carpeta limpia, con los archivos versionados y sus dependencias locales. Resultado: **24 suites y 290/290 pruebas aprobadas, sin casos omitidos dentro de las suites ejecutadas**. Los cuatro casos de autenticación se integran como `auth.otp-profile.test.js`; el caso HSTS ajeno no forma parte del conjunto. No se ejecutan los dos ensayos externos indicados arriba.

ESLint aprueba los cinco archivos de servidor modificados por R2. Los controles globales del árbol base conservan dos incidencias ajenas a esos cambios:

- `src/server.js:39`: `preserve-caught-error` exige conservar la causa del error de URL.
- `public/modules/r_user/r_user.js:415`: el scanner de HTML dinámico señala las dos expresiones que presentan los textos Sí/No del estado OTP.

Ambos archivos coinciden con el commit base dentro de la candidata. No se incorporan otras ediciones locales ni se desactivan controles para ocultar esos resultados. El detalle resumido queda en [validacion-parche-ofertas-otp-r2.json](validacion-parche-ofertas-otp-r2.json).

No se modifican dependencias ni esquema de base de datos. El motor Docker local no estaba disponible: no se certifican construcción de imagen ni despliegue ejecutados. La aplicación en producción requiere seguir el instructivo, comprobar compatibilidad del código instalado, conservar su clave OTP y ejecutar las comprobaciones posteriores. Subir este código a Git no sustituye esa instalación manual.
