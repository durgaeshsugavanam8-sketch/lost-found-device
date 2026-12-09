FROM python:3.12-slim
WORKDIR /app
COPY . .
ENV LOOP_HOST=0.0.0.0
ENV LOOP_PORT=8000
EXPOSE 8000
VOLUME ["/app/data"]
CMD ["python", "server.py"]
