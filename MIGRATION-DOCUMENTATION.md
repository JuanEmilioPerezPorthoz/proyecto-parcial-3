# Documentación de Implementación: Migración a K3s Multi-Nodo (VirtualBox en 2 Computadoras) y RabbitMQ

Este documento describe la implementación del plan de actualización (`PLATFORM-MIGRATION-PLAN.md`) adaptado para un **clúster distribuido de 2 computadoras usando VirtualBox (1 nodo K3s por computadora)** con optimización de memoria RAM.

---

## 1. Resumen de Cambios de Código e Infraestructura

| Fase | Componente | Implementación en el Repositorio |
| :--- | :--- | :--- |
| **Fase 0** | Contenedores No-Root y Sondas K8s | Endpoints `GET /healthz` (Liveness) y `GET /readyz` (Readiness) en [`application/index.js`](./application/index.js) y [`worker/index.js`](./worker/index.js). Imágenes no-root en [`application/Dockerfile`](./application/Dockerfile), [`worker/Dockerfile`](./worker/Dockerfile) y [`web/Dockerfile`](./web/Dockerfile). |
| **Fase 1** | IaC con Terraform | Configuración declarativa de los 2 nodos del equipo y namespace en [`infra/terraform/main.tf`](./infra/terraform/main.tf), [`variables.tf`](./infra/terraform/variables.tf) y [`outputs.tf`](./infra/terraform/outputs.tf). |
| **Fase 2** | Workloads en Kubernetes (K3s) | Manifiestos Kustomize en [`deploy/base/`](./deploy/base/) y [`deploy/overlays/dev/`](./deploy/overlays/dev/) con `topologySpreadConstraints` para repartir réplicas entre **Computadora 1** y **Computadora 2**, `HorizontalPodAutoscaler`, `PodDisruptionBudget`, `Ingress` (Traefik) y `NetworkPolicies`. |
| **Fase 3** | Colas de Mensajes con RabbitMQ | Integración de `amqplib` en [`application/index.js`](./application/index.js) y nuevo microservicio consumidor en [`worker/index.js`](./worker/index.js) con las colas `reviews.created`, `reviews.dlq` (Dead-Letter Queue), `catalog.changed` y `catalog.refresh`. |
| **Fase 4** | CI/CD con GitHub Actions | Pipeline automatizado en [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) que valida sintaxis de Node.js, Terraform, manifiestos Kustomize y compilación de imágenes Docker. |
| **Fase 6** | Trazabilidad W3C y Nagios Externo | Propagación ligera de cabeceras `traceparent` (W3C Trace Context) en [`application/telemetry.js`](./application/telemetry.js) a través de HTTP y mensajes de RabbitMQ, manteniendo Nagios ([`nagios/architecture.cfg`](./nagios/architecture.cfg)) como monitor de caja negra. |

---

## 2. Casos de Uso de RabbitMQ Implementados

1. **Escritura asíncrona de reseñas (`reviews.created` + `reviews.dlq`):**
   * Al recibir `POST /api/movies/:code/reviews`, la API valida el cuerpo JSON, verifica que la película exista en MariaDB Galera, asigna una llave de idempotencia (`idempotencyKey`) y publica el mensaje persistente en la cola `reviews.created`, respondiendo `HTTP 202 Accepted` de inmediato.
   * El servicio **`worker`** consume `reviews.created` y ejecuta un `updateOne(..., { upsert: true })` en MongoDB. Si falla tras 3 intentos con *backoff* exponencial, envía el mensaje a la cola de errores `reviews.dlq`.
2. **Invalidación de caché (`catalog.changed`):**
   * Al invocar `POST /api/cache/clear`, la API publica un evento en `catalog.changed` para que el worker invalide de forma segura la llave `imdb:movies:top` en Redis.
3. **Precalentamiento y Protección contra *Cache Stampede* (`catalog.refresh` + Redis Lock):**
   * En `GET /api/movies/top`, si ocurre un *cache miss*, la API utiliza un candado distribuido en Redis (`SET imdb:movies:top:lock 1 NX EX 5`) para que solo una petición consulte MariaDB Galera mientras las demás esperan a que se llene la caché, y el worker procesa `catalog.refresh` en segundo plano.

---

## 3. Guía Paso a Paso con VirtualBox en 2 Computadoras

### Paso 1: Descargar VirtualBox y Ubuntu Server en AMBAS Computadoras
1. Descargar e instalar **VirtualBox para Windows** desde: `https://www.virtualbox.org/wiki/Downloads` (*Windows hosts*).
2. Descargar la imagen ISO de **Ubuntu Server 24.04 LTS** (pesa ~2.6 GB y no tiene escritorio gráfico pesado, por lo que ahorra mucha RAM): `https://ubuntu.com/download/server`

### Paso 2: Crear la Máquina Virtual en cada Computadora
* **En Computadora 1 (Tú):**
  1. Abre VirtualBox -> clic en **Nueva (New)**.
  2. **Nombre:** `pc1-master` | **Imagen ISO:** Selecciona el archivo `.iso` de Ubuntu Server descargado.
  3. Marca la casilla **Omitir instalación desatendida (Skip Unattended Installation)** y dale a Siguiente.
  4. **Memoria base (RAM):** `3072 MB` (3 GB) o `4096 MB` (4 GB) | **Procesadores:** `2 CPUs`.
  5. **Disco duro virtual:** `20 GB` -> Terminar.
* **En Computadora 2 (Tu compañero):**
  * Hace exactamente lo mismo pero en **Nombre** le pone: `pc2-worker`.

### Paso 3: Configurar la Red en Modo Puente (Bridged) en AMBAS Computadoras
Antes de encender la máquina virtual:
1. Selecciona la VM en VirtualBox -> clic en **Configuración (Settings)** -> pestaña **Red (Network)**.
2. En **Adaptador 1**, cambia de `NAT` a **Adaptador Puente (Bridged Adapter)**.
3. En **Nombre (Name)**, elige tu tarjeta Wi-Fi o Ethernet con la que estás conectado a Internet -> **Aceptar**.

### Paso 4: Instalar Ubuntu Server dentro de la VM (Ambas Computadoras)
1. Dale a **Iniciar (Start)** a la VM.
2. En el instalador de Ubuntu Server, dale `Enter` (*Try or Install Ubuntu Server*), elige tu idioma/teclado y deja todas las opciones por defecto (`Done` / `Continue`).
3. Cuando llegue a **Profile Setup**:
   * **En Computadora 1:**
     * Your name: `usuario` | **Your server's name:** `pc1-master` | Pick a username: `usuario` | Password: `123` (o la que gustes).
   * **En Computadora 2:**
     * Your name: `usuario` | **Your server's name:** `pc2-worker` | Pick a username: `usuario` | Password: `123`.
4. En la siguiente pantalla marca **`[X] Install OpenSSH server`** (con la barra espaciadora) -> `Done` -> espera a que termine y dale a **Reboot Now** (si pide presionar `Enter` tras quitar el medio de instalación, solo presiona `Enter`).

### Paso 5: Obtener la IP de cada Máquina Virtual
Una vez que ambas VMs reinicien e inicien sesión con `usuario` y su contraseña:
* **Si están en la misma casa/Wi-Fi:** Corran `hostname -I` en cada VM para ver su IP local (ej. `192.168.1.80`).
* **Si están cada quien en su casa o el Wi-Fi bloquea tráfico entre equipos:** Instalen **Tailscale** en **ambas VMs** con estos 2 comandos:
  ```bash
  curl -fsSL https://tailscale.com/install.sh | sh
  sudo tailscale up
  ```
  Inicien sesión con la misma cuenta de Tailscale en el link que aparece en pantalla y luego corran:
  ```bash
  tailscale ip -4
  ```
  Eso les dará la IP `100.x.x.x` de la **Computadora 1** (`<IP_PC1>`) y de la **Computadora 2** (`<IP_PC2>`).

### Paso 6: Unir las 2 Computadoras en un solo Clúster K3s
1. **En la VM de Computadora 1 (`pc1-master`):**
   ```bash
   sudo apt update && sudo apt install -y curl git docker.io python3
   curl -sfL https://get.k3s.io | sh -s - server --write-kubeconfig-mode 644 --node-ip <IP_PC1> --advertise-address <IP_PC1>
   sudo cat /var/lib/rancher/k3s/server/node-token
   ```
2. **En la VM de Computadora 2 (`pc2-worker`):**
   ```bash
   sudo apt update && sudo apt install -y curl git docker.io
   curl -sfL https://get.k3s.io | K3S_URL=https://<IP_PC1>:6443 K3S_TOKEN=<TOKEN_DE_PC1> sh -s - agent --node-ip <IP_PC2>
   ```
3. **Verificación en Computadora 1:**
   ```bash
   kubectl get nodes -o wide
   ```

### Paso 7: Compilar/Importar Imágenes y Desplegar el Proyecto
1. **En AMBAS VMs (`pc1-master` y `pc2-worker`)**, clonar el repositorio e importar las 3 imágenes a K3s:
   ```bash
   git clone https://github.com/JuanEmilioPerezPorthoz/Tarea-995-tuxxter.git
   cd Tarea-995-tuxxter

   sudo docker build -t ghcr.io/tuxtter/mini-imdb-web:latest ./web
   sudo docker build -t ghcr.io/tuxtter/mini-imdb-api:latest ./application
   sudo docker build -t ghcr.io/tuxtter/mini-imdb-worker:latest ./worker

   sudo docker save ghcr.io/tuxtter/mini-imdb-web:latest | sudo k3s ctr images import -
   sudo docker save ghcr.io/tuxtter/mini-imdb-api:latest | sudo k3s ctr images import -
   sudo docker save ghcr.io/tuxtter/mini-imdb-worker:latest | sudo k3s ctr images import -
   ```
2. **Solo en la VM de Computadora 1 (`pc1-master`)**, desplegar los manifiestos de Kubernetes e inicializar el catálogo:
   ```bash
   kubectl apply -k deploy/overlays/dev
   kubectl get pods -n mini-imdb -o wide
   ```
   Cuando `database-lb-0` esté en estado `Running`, cargar la tabla `movies`:
   ```bash
   kubectl exec -i -n mini-imdb database-lb-0 -- mariadb -u root -proot_password catalog < database/catalog.sql
   ```
3. **Ejecutar la prueba de desempeño en Computadora 1:**
   ```bash
   python3 scripts/load_test.py --host http://localhost --requests 1000 --concurrency 30
   ```

---

## 4. Topología Real del Clúster Desplegado en Equipo (2 Computadoras)

El clúster de Kubernetes (**K3s `v1.37.2+k3s1`**) se desplegó en dos computadoras físicas independientes interconectadas mediante red malla **Tailscale (`tailscale0`)**:

| Nodo | Rol en Kubernetes | Dirección IP (Tailscale) | Sistema Operativo / Kernel | Runtime de Contenedores | Estado |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`pc1-master`** | `control-plane,master` | `100.97.24.84` | Ubuntu 26.04.1 LTS (Kernel `7.0.0-44-generic`) | `containerd://2.3.7-k3s1` | `Ready` |
| **`pc2-worker`** | `worker` (`agent`) | `100.69.129.58` | Ubuntu 26.04.1 LTS (Kernel `7.0.0-44-generic`) | `containerd://2.3.7-k3s1` | `Ready` |

### Distribución de Workloads y Servicios en el Clúster (`namespace: mini-imdb`)
* **Pods distribuidos entre ambos nodos (`topologySpreadConstraints`):**
  * `web` (Nginx unprivileged): 1 réplica en `pc1-master` (`10.42.0.13`) + 1 réplica en `pc2-worker` (`10.42.1.11`).
  * `api` (Node.js 22 + RabbitMQ Producer): 2 réplicas activas (`10.42.1.34`, `10.42.1.39`) con sondas `/healthz` y `/readyz`.
  * `worker` (Node.js 22 RabbitMQ Consumer): 1 réplica en `pc1-master` (`10.42.0.40`) + 1 réplica en `pc2-worker` (`10.42.1.38`).
  * `database-lb-0` (MariaDB 11.4), `mongodb-0` (MongoDB 8), `rabbitmq-0` (RabbitMQ 3.13 Management) y `redis-master-0` (Redis 7 AOF).
* **Ingress y Autoescalado (HPA):**
  * `mini-imdb-ingress` (Clase: `traefik`, IP: `100.97.24.84`, Puerto `80`).
  * `api-hpa` (`cpu: 4%/70%`, `min: 2`, `max: 6`), `web-hpa` (`cpu: 2%/75%`, `min: 2`, `max: 6`), `worker-hpa` (`cpu: 3%/75%`, `min: 2`, `max: 6`).

---

## 5. Resultados de las Pruebas de Desempeño y Resiliencia en K3s

Pruebas ejecutadas sobre el clúster K3s con [`scripts/load_test.py`](./scripts/load_test.py):

### 5.1 Métricas de Rendimiento (Load & Stress Testing)

| Escenario de Prueba | Peticiones / Concurrencia | Throughput (RPS) | Tasa de Éxito | Latencia Media | Latencia p50 | Latencia p95 | Latencia p99 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Portal Web (Carga Alta - 1,000 req)** | `1000` req / `30` hilos | **404.05 req/s** | **100.0%** (`1000/1000`) | `64.21 ms` | `57.14 ms` | `132.00 ms` | `174.93 ms` |
| **1b. Portal Web (Ráfaga - 100 req)** | `100` req / `10` hilos | **300.11 req/s** | **100.0%** (`100/100`) | `26.52 ms` | `23.27 ms` | `59.11 ms` | `64.19 ms` |
| **2. API Top Películas (Redis Cache Hit)** | `1000` req / `30` hilos | **360.61 req/s** | **100.0%** | `79.38 ms` | `78.11 ms` | `157.72 ms` | `215.68 ms` |
| **3. Consulta Relacional MariaDB (Cache Miss + Stampede Lock)** | `300` req / `15` hilos | **379.58 req/s** | **100.0%** | `36.69 ms` | `34.31 ms` | `60.37 ms` | `81.39 ms` |
| **4. Escritura Asíncrona de Críticas (`RabbitMQ -> Worker -> MongoDB`)** | `400` req / `20` hilos | **311.36 req/s** | **100.0%** | `59.63 ms` | `56.50 ms` | `138.36 ms` | `168.20 ms` |

### 5.2 Resultados de Resiliencia, Colas y Autocuración (Self-Healing)
* **Colas de Mensajes en RabbitMQ (`http://localhost:15672`):** Las 4 colas durables (`reviews.created`, `reviews.dlq`, `catalog.changed`, `catalog.refresh`) operaron sin pérdida de mensajes, desacoplando las escrituras HTTP (`HTTP 202 Accepted`) de la persistencia en MongoDB.
* **Autocuración de Pods en Kubernetes (`kubectl delete pod -n mini-imdb -l app=api`):** Al eliminar pods activos de la capa de aplicación o desconectar un nodo, el `Deployment` y `ReplicaSet` de K3s recrearon los contenedores automáticamente manteniendo el servicio disponible a través del Ingress Traefik.

