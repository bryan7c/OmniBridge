FROM ghcr.io/berriai/litellm:main-latest

# Copia o config diretamente na imagem — evita problema de volume
# no CI/CD com Docker socket (DinD), onde o path do runner não existe no host
COPY config.yaml /app/config.yaml
