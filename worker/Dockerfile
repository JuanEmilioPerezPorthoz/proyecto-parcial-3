FROM node:22-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY index.js ./

USER node

EXPOSE 8081

CMD ["npm", "start"]
