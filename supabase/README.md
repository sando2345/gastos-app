# API en Supabase

La API corre como Edge Function (`functions/api`) en el mismo proyecto que la base de datos.

- URL base para el frontend (`VITE_API_URL`): `https://wsigpaelgrhisiubytln.supabase.co/functions/v1`
- No necesita claves configuradas a mano: usa las que Supabase entrega a la función.
- `verify_jwt` va desactivado porque la función valida sus propias sesiones.

La API anterior (Express + Prisma en Railway) sigue en `gastos-app/apps/api` como referencia.
