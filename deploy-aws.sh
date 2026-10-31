#!/usr/bin/env bash
# Construye y publica en Amazon ECR las imágenes del módulo de Autenticación:
#   <repo>:<tag>          -> imagen de producción (App Runner / ECS)
#   <repo>:migrate-<tag>  -> imagen de migraciones (npx prisma migrate deploy)
#
# Requisitos: AWS CLI v2 configurado (aws configure / variables AWS_*) y Docker.
# Uso:
#   ./deploy-aws.sh                      # región y repositorio por defecto
#   AWS_REGION=us-east-1 ECR_REPOSITORY=autenticacion IMAGE_TAG=v1.0.0 ./deploy-aws.sh
set -euo pipefail

AWS_REGION="${AWS_REGION:-us-east-1}"
ECR_REPOSITORY="${ECR_REPOSITORY:-autenticacion}"
IMAGE_TAG="${IMAGE_TAG:-$(date +%Y%m%d-%H%M%S)}"
# App Runner solo ejecuta linux/amd64; se fija para que el build sea igual en cualquier máquina
PLATFORM="linux/amd64"

cd "$(dirname "$0")"

command -v aws >/dev/null || { echo "ERROR: AWS CLI no está instalado" >&2; exit 1; }
command -v docker >/dev/null || { echo "ERROR: Docker no está instalado" >&2; exit 1; }

AWS_ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
REGISTRY="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
IMAGE_URI="${REGISTRY}/${ECR_REPOSITORY}"

echo "==> Cuenta ${AWS_ACCOUNT_ID} | región ${AWS_REGION} | repositorio ${ECR_REPOSITORY} | tag ${IMAGE_TAG}"

# 1. Repositorio ECR (se crea solo la primera vez, con escaneo de vulnerabilidades)
if ! aws ecr describe-repositories --region "$AWS_REGION" --repository-names "$ECR_REPOSITORY" >/dev/null 2>&1; then
  echo "==> Creando repositorio ECR ${ECR_REPOSITORY}"
  aws ecr create-repository \
    --region "$AWS_REGION" \
    --repository-name "$ECR_REPOSITORY" \
    --image-scanning-configuration scanOnPush=true \
    --encryption-configuration encryptionType=AES256 >/dev/null
fi

# 2. Autenticación de Docker en ECR (token válido por 12 horas)
echo "==> Autenticando Docker en ${REGISTRY}"
aws ecr get-login-password --region "$AWS_REGION" \
  | docker login --username AWS --password-stdin "$REGISTRY"

# 3. Build de las imágenes (la de producción es la última etapa del Dockerfile)
echo "==> Construyendo imagen de producción"
docker build --platform "$PLATFORM" -t "${ECR_REPOSITORY}:${IMAGE_TAG}" .

echo "==> Construyendo imagen de migraciones"
docker build --platform "$PLATFORM" --target migrate -t "${ECR_REPOSITORY}:migrate-${IMAGE_TAG}" .

# 4. Tag y push a ECR
echo "==> Publicando en ECR"
docker tag "${ECR_REPOSITORY}:${IMAGE_TAG}" "${IMAGE_URI}:${IMAGE_TAG}"
docker tag "${ECR_REPOSITORY}:${IMAGE_TAG}" "${IMAGE_URI}:latest"
docker tag "${ECR_REPOSITORY}:migrate-${IMAGE_TAG}" "${IMAGE_URI}:migrate-${IMAGE_TAG}"

docker push "${IMAGE_URI}:${IMAGE_TAG}"
docker push "${IMAGE_URI}:latest"
docker push "${IMAGE_URI}:migrate-${IMAGE_TAG}"

echo
echo "Imágenes publicadas:"
echo "  Producción:  ${IMAGE_URI}:${IMAGE_TAG}   (también :latest)"
echo "  Migraciones: ${IMAGE_URI}:migrate-${IMAGE_TAG}"
echo
echo "Siguiente paso: ejecutar la migración en RDS (ver AWS_DEPLOY_AUTH.md, sección 3)"
echo "y después desplegar ${IMAGE_URI}:${IMAGE_TAG} en App Runner o ECS."
