# Despliegue en AWS — Módulo de Autenticación

Orden del paso a producción:

1. Aprovisionar **RDS PostgreSQL** privado (sección 1).
2. Guardar `DATABASE_URL` y `JWT_SECRET` en **Secrets Manager** (sección 2).
3. Publicar las imágenes en ECR con `./deploy-aws.sh`.
4. Ejecutar **`npx prisma migrate deploy`** contra RDS (sección 3).
5. Desplegar el servicio en **App Runner** o **ECS Fargate** (sección 2).

`deploy-aws.sh` publica dos imágenes en el mismo repositorio:

| Tag | Uso |
|---|---|
| `autenticacion:<tag>` / `:latest` | Servicio en producción (`node src/server.js`, puerto 3004) |
| `autenticacion:migrate-<tag>` | Tarea única de migración (`npx prisma migrate deploy`), incluye el CLI de Prisma |

> Requisitos locales: Docker y AWS CLI v2 (`winget install Amazon.AWSCLI`, luego `aws configure`).
> En Windows ejecuta el script desde Git Bash: `./deploy-aws.sh`.

Variables usadas en los comandos de esta guía:

```bash
export AWS_REGION=us-east-1
export VPC_ID=vpc-xxxxxxxx                       # VPC donde vivirán RDS y el servicio
export SUBNETS=subnet-aaaa,subnet-bbbb           # subredes privadas (al menos 2 AZ)
```

---

## 1. Base de datos PostgreSQL en RDS

### Configuración mínima (capa gratuita)

| Parámetro | Valor |
|---|---|
| Plantilla | **Free tier** (o *Sandbox*, según la consola) |
| Motor | PostgreSQL 16 |
| Clase | `db.t4g.micro` (o `db.t3.micro`) |
| Despliegue | Single-AZ |
| Almacenamiento | 20 GiB `gp3`, autoescalado desactivado |
| **Nombre de base inicial** | `autenticacion` (si se deja vacío, RDS no crea la base) |
| Acceso público | **No** |
| Copias automáticas | 1 día |

### Restricción de acceso

La base no es pública y solo acepta conexiones al puerto 5432 desde el grupo
de seguridad del servicio (`sg-auth-app`), nunca desde `0.0.0.0/0`:

```bash
# Grupo del servicio (tareas ECS / conector VPC de App Runner / tarea de migración)
APP_SG=$(aws ec2 create-security-group --group-name sg-auth-app \
  --description "Servicio Autenticacion" --vpc-id "$VPC_ID" --query GroupId --output text)

# Grupo de RDS: entrada 5432 únicamente desde sg-auth-app
RDS_SG=$(aws ec2 create-security-group --group-name sg-auth-rds \
  --description "RDS Autenticacion" --vpc-id "$VPC_ID" --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id "$RDS_SG" \
  --protocol tcp --port 5432 --source-group "$APP_SG"

aws rds create-db-subnet-group --db-subnet-group-name auth-db-subnets \
  --db-subnet-group-description "Subredes privadas Autenticacion" \
  --subnet-ids ${SUBNETS//,/ }

# Contraseña solo alfanumérica: así no hay que codificarla dentro de la URL
DB_PASSWORD=$(openssl rand -hex 16)

aws rds create-db-instance \
  --db-instance-identifier autenticacion-db \
  --engine postgres --engine-version 16 \
  --db-instance-class db.t4g.micro \
  --allocated-storage 20 --storage-type gp3 \
  --db-name autenticacion \
  --master-username auth_admin --master-user-password "$DB_PASSWORD" \
  --db-subnet-group-name auth-db-subnets \
  --vpc-security-group-ids "$RDS_SG" \
  --no-publicly-accessible --no-multi-az \
  --backup-retention-period 1 --storage-encrypted

aws rds wait db-instance-available --db-instance-identifier autenticacion-db
DB_HOST=$(aws rds describe-db-instances --db-instance-identifier autenticacion-db \
  --query 'DBInstances[0].Endpoint.Address' --output text)
```

---

## 2. Variables de entorno del contenedor

| Variable | Valor | Tipo |
|---|---|---|
| `DATABASE_URL` | `postgresql://auth_admin:<DB_PASSWORD>@<DB_HOST>:5432/autenticacion?schema=public&sslmode=require` | **Secreto** |
| `JWT_SECRET` | Cadena aleatoria de ≥ 32 caracteres. **Debe ser idéntica a la del API Gateway** | **Secreto** |
| `PORT` | `3004` (ya definido en la imagen) | Opcional |
| `JWT_EXPIRES_IN` | `1h` por defecto | Opcional |
| `BCRYPT_SALT_ROUNDS` | `10` por defecto | Opcional |

`sslmode=require` es obligatorio: RDS PostgreSQL 15+ rechaza conexiones sin TLS.
Las variables `SEED_*` **no** van en el servicio, solo en la tarea de seed (sección 3).

Guarda los dos secretos en Secrets Manager. Nunca van en la imagen ni en texto plano:

```bash
aws secretsmanager create-secret --name auth/DATABASE_URL \
  --secret-string "postgresql://auth_admin:${DB_PASSWORD}@${DB_HOST}:5432/autenticacion?schema=public&sslmode=require"
aws secretsmanager create-secret --name auth/JWT_SECRET \
  --secret-string "$(openssl rand -hex 48)"
```

### App Runner

- **Fuente**: ECR, imagen `autenticacion:<tag>`. **Puerto**: `3004`.
- **Health check**: HTTP, ruta `/health`.
- **Variables de entorno → Secretos**: `DATABASE_URL` y `JWT_SECRET` apuntando al ARN de cada secreto.
  El *instance role* necesita `secretsmanager:GetSecretValue` sobre `auth/*`.
- **Redes → Salida**: *Custom VPC* con un **conector VPC** en `$SUBNETS` y el grupo `sg-auth-app`
  (sin esto App Runner no llega a la RDS privada).

### ECS Fargate

Fragmento de la definición del contenedor (el *execution role* necesita
`secretsmanager:GetSecretValue` y permisos de ECR/CloudWatch Logs):

```json
{
  "name": "autenticacion",
  "image": "<ACCOUNT_ID>.dkr.ecr.us-east-1.amazonaws.com/autenticacion:<tag>",
  "portMappings": [{ "containerPort": 3004 }],
  "secrets": [
    { "name": "DATABASE_URL", "valueFrom": "arn:aws:secretsmanager:us-east-1:<ACCOUNT_ID>:secret:auth/DATABASE_URL-xxxxxx" },
    { "name": "JWT_SECRET",   "valueFrom": "arn:aws:secretsmanager:us-east-1:<ACCOUNT_ID>:secret:auth/JWT_SECRET-xxxxxx" }
  ],
  "healthCheck": {
    "command": ["CMD-SHELL", "node -e \"fetch('http://localhost:3004/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""]
  }
}
```

El servicio usa `$SUBNETS`, el grupo `sg-auth-app` y, si es público, un ALB con health check en `/health`.

> **AWS Academy (Learner Lab)**: no se pueden crear roles IAM; usa `LabRole` como
> *execution role* / *task role* (ya incluye ECR, Secrets Manager y CloudWatch).

---

## 3. Aplicar la estructura de la base (antes de recibir tráfico)

El comando es:

```bash
npx prisma migrate deploy
```

Aplica en orden las migraciones de `prisma/migrations/` que falten. No genera
migraciones nuevas ni borra datos, y se puede repetir sin efectos: si no hay
pendientes, responde `No pending migrations to apply.`

Como la RDS es privada, se ejecuta **dentro de la VPC** como tarea única de
Fargate con la imagen `migrate-<tag>`, que ya trae ese comando como `CMD`:

```bash
aws ecs create-cluster --cluster-name autenticacion   # solo la primera vez

cat > migrate-task.json <<EOF
{
  "family": "autenticacion-migrate",
  "requiresCompatibilities": ["FARGATE"],
  "networkMode": "awsvpc",
  "cpu": "256", "memory": "512",
  "executionRoleArn": "arn:aws:iam::<ACCOUNT_ID>:role/<EXECUTION_ROLE>",
  "containerDefinitions": [{
    "name": "migrate",
    "image": "<ACCOUNT_ID>.dkr.ecr.${AWS_REGION}.amazonaws.com/autenticacion:migrate-<tag>",
    "essential": true,
    "secrets": [{ "name": "DATABASE_URL", "valueFrom": "<ARN de auth/DATABASE_URL>" }],
    "logConfiguration": { "logDriver": "awslogs", "options": {
      "awslogs-group": "/ecs/autenticacion-migrate", "awslogs-region": "${AWS_REGION}",
      "awslogs-stream-prefix": "migrate", "awslogs-create-group": "true" } }
  }]
}
EOF
aws ecs register-task-definition --cli-input-json file://migrate-task.json

TASK_ARN=$(aws ecs run-task --cluster autenticacion --launch-type FARGATE \
  --task-definition autenticacion-migrate \
  --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS],securityGroups=[$APP_SG],assignPublicIp=DISABLED}" \
  --query 'tasks[0].taskArn' --output text)

aws ecs wait tasks-stopped --cluster autenticacion --tasks "$TASK_ARN"
aws ecs describe-tasks --cluster autenticacion --tasks "$TASK_ARN" \
  --query 'tasks[0].containers[0].exitCode'          # 0 = migración aplicada
```

> Las subredes privadas necesitan salida a ECR (NAT Gateway o endpoints VPC de
> ECR/S3/Logs/Secrets Manager) para descargar la imagen. En subredes públicas
> usa `assignPublicIp=ENABLED`. El grupo `sg-auth-rds` sigue sin aceptar nada de Internet.

Solo con `exitCode = 0` se despliega o actualiza el servicio (sección 2). Repite
este paso en cada versión que traiga migraciones nuevas, **antes** de cambiar la imagen del servicio.

### Usuarios iniciales (opcional, una sola vez)

La misma imagen ejecuta el seed (crea `admin` y `estudiante` con BCrypt) si se
sobrescribe el comando y se pasan las credenciales iniciales:

```bash
aws ecs run-task --cluster autenticacion --launch-type FARGATE \
  --task-definition autenticacion-migrate \
  --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS],securityGroups=[$APP_SG],assignPublicIp=DISABLED}" \
  --overrides '{"containerOverrides":[{"name":"migrate","command":["npx","prisma","db","seed"],
    "environment":[{"name":"SEED_ADMIN_USUARIO","value":"admin"},{"name":"SEED_ADMIN_CLAVE","value":"<clave>"},
                   {"name":"SEED_ESTUDIANTE_USUARIO","value":"estudiante"},{"name":"SEED_ESTUDIANTE_CLAVE","value":"<clave>"}]}]}'
```

Cambia esas contraseñas después del primer acceso: los *overrides* quedan visibles en la descripción de la tarea.
