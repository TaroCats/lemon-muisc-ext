FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY src/ ./src/
ENV PORT=7984
EXPOSE 7984
CMD ["node", "src/index.js"]
