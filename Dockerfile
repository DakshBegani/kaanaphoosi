# Build stage: compile the Vite client and bundle the Express server
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
# kokoro-js (optional local TTS) drags in onnxruntime-node, whose installer tries to fetch CUDA builds.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm_config_onnxruntime_node_install_cuda=skip
RUN npm ci
COPY . .
RUN npm run build

# Runtime stage: Node serves the client bundle and the API on $PORT
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY package*.json ./
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm_config_onnxruntime_node_install_cuda=skip
RUN npm ci --omit=dev --omit=optional
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
COPY --from=build /app/server/engine/presets ./server/engine/presets
EXPOSE 8080
CMD ["node", "dist/server/index.js"]
