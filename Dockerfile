FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm install --production

COPY . .

# Crear directorio para la base de datos
RUN mkdir -p /app/db

EXPOSE 3000

CMD ["node", "server.js"]
