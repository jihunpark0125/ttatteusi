# 따뜨시 — Cloud Run 등 컨테이너 배포용
# 의존성 없는 Node 서버 + 미리 만든 서울 지도 타일(data/seoul, 약 25MB)
FROM node:22-slim
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY package.json server.mjs ./
COPY lib ./lib
COPY public ./public
COPY data/seoul ./data/seoul
COPY data/shelters.json ./data/shelters.json
# 날씨·쉼터·대중교통 캐시를 쓰는 폴더 (컨테이너 안 임시 저장)
RUN mkdir -p data/cache && chown -R node:node data
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
