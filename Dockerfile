# Fredonne, ça note : site statique servi par nginx.
FROM nginx:1.27-alpine

COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/40-fredonne-config.sh /docker-entrypoint.d/40-fredonne-config.sh
COPY public/ /usr/share/nginx/html/
RUN chmod +x /docker-entrypoint.d/40-fredonne-config.sh \
 && chown -R nginx:nginx /usr/share/nginx/html

# Identifiant client OAuth Google (facultatif, pour l'export Drive). Lu au démarrage.
ENV GOOGLE_CLIENT_ID=""

EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1/healthz || exit 1
