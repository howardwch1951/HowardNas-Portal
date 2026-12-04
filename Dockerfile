FROM node:18-bullseye-slim

# 安裝 SSH 客戶端 (遠端開關機功能需要)
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 先複製套件清單並安裝 (利用 Docker 快取加速)
COPY package*.json ./
RUN npm install --production

# 複製其餘專案程式碼
COPY . .

# 暴露 3000 連接埠
EXPOSE 3000

CMD ["node", "server.js"]