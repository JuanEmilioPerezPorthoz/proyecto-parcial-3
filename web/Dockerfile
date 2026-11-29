FROM nginxinc/nginx-unprivileged:1.27-alpine

COPY nginx-k8s.conf /etc/nginx/conf.d/default.conf
COPY site1/index.html /usr/share/nginx/html/index.html
COPY catalog.js /usr/share/nginx/catalog.js
COPY catalog.css /usr/share/nginx/catalog.css

USER nginx

EXPOSE 8080
