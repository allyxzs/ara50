FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
COPY assets ./assets
ENV NODE_ENV=production PORT=3400 DB_PATH=/data/ara50.sqlite
EXPOSE 3400
VOLUME ["/data"]
CMD ["node", "src/server.js"]
