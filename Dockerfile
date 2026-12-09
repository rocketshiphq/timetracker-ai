FROM python:3.12-slim AS extension
COPY extension /src/extension
# organization.json is optional (an unconfigured build has only the example).
COPY organization*.json /src/
RUN python /src/extension/scripts/package.py --output /extension.zip

FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PORT=8080 TT_STATIC_DIR=/srv/web
WORKDIR /srv/backend
COPY backend/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY backend/app ./app
COPY organization*.json /srv/
COPY web /srv/web
COPY --from=extension /extension.zip /srv/downloads/extension.zip
RUN useradd -u 10001 app && chown -R app /srv
USER app
CMD exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT} --proxy-headers --forwarded-allow-ips='*'
