# Implementación del Plan de Migración de Plataforma (`PLATFORM-MIGRATION-PLAN.md`): Kubernetes (K3s Multi-Nodo), Colas Asíncronas (RabbitMQ), IaC (Terraform) y CI/CD

> **Sistemas Distribuidos - Migración a Kubernetes Multi-Nodo**  
> **Autores:**  
> - Juan Emilio Perez Porthoz  
> - Jade Mabel Juarez Arvizu  

---

## Tabla de Contenido de los Entregables

1. [ENTREGABLE 1: Documentación de la Implementación (`PLATFORM-MIGRATION-PLAN.md`)](#1-entregable-1-documentación-de-la-implementación-platform-migration-planmd)
   - [1.1 Topología del Clúster K3s en 2 Computadoras (1 Nodo por Computadora)](#11-topología-del-clúster-k3s-en-2-computadoras-1-nodo-por-computadora)
   - [1.2 Fase 0 y Fase 1: Imágenes No-Root, Sondas Kubernetes e IaC con Terraform](#12-fase-0-y-fase-1-imágenes-no-root-sondas-kubernetes-e-iac-con-terraform)
   - [1.3 Fase 2: Despliegue de Workloads en Kubernetes, Traefik Ingress y Autoescalado (HPA)](#13-fase-2-despliegue-de-workloads-en-kubernetes-traefik-ingress-y-autoescalado-hpa)
   - [1.4 Fase 3: Arquitectura Orientada a Eventos con RabbitMQ y Microservicio `worker/`](#14-fase-3-arquitectura-orientada-a-eventos-con-rabbitmq-y-microservicio-worker)
   - [1.5 Fase 4 y Fase 6: Pipeline CI/CD (GitHub Actions) y Trazabilidad W3C](#15-fase-4-y-fase-6-pipeline-cicd-github-actions-y-trazabilidad-w3c)
2. [ENTREGABLE 2: Estructura del Repositorio del Proyecto y Código Actualizado](#2-entregable-2-estructura-del-repositorio-del-proyecto-y-código-actualizado)
3. [ENTREGABLE 3: Resultados de las Pruebas de Desempeño y Autocuración en Kubernetes](#3-entregable-3-resultados-de-las-pruebas-de-desempeño-y-autocuración-en-kubernetes)

---

# 1. ENTREGABLE 1: Documentación de la Implementación (`PLATFORM-MIGRATION-PLAN.md`)

Esta implementación migra la arquitectura de 3 capas de **Mini-IMDb** desde un entorno local de Docker Compose hacia un **clúster distribuido real de Kubernetes (`K3s`) desplegado en 2 computadoras físicas independientes** (un nodo del clúster en cada computadora del equipo), incorporando colas de mensajería asíncrona con **RabbitMQ**, un microservicio consumidor **`worker`**, Infraestructura como Código con **Terraform** y automatización **CI/CD con GitHub Actions** (optimizando el consumo de memoria RAM al omitir agentes pesados de reconciliación continua de la Fase 5).

```mermaid
flowchart LR
    gh[GitHub Repo] -->|push / PR| gha[GitHub Actions CI/CD<br/>Validate Node.js, Terraform, Kustomize & Build Images]

    subgraph k3s["Clúster K3s Multi-Nodo (2 Computadoras Físicas vía Tailscale Mesh)"]
        subgraph pc1["Computadora 1: pc1-master (100.97.24.84) - Control Plane & Worker"]
            ing[Traefik Ingress :80] --> web1[Pod: web Nginx]
            api1[Pod: api Node.js]
            worker1[Pod: worker Consumer]
            mq[[StatefulSet: RabbitMQ]]
            redis[(StatefulSet: Redis AOF)]
            mariadb[(StatefulSet: MariaDB Catalog)]
            mongo[(StatefulSet: MongoDB Reviews)]
        end

        subgraph pc2["Computadora 2: pc2-worker (100.69.129.58) - Worker Node"]
            web2[Pod: web Nginx]
            api2[Pod: api Node.js]
            worker2[Pod: worker Consumer]
        end

        ing --> web2
        web1 & web2 -->|/api/*| api1 & api2
        api1 & api2 -->|Cache & Stampede Lock| redis
        api1 & api2 -->|SQL Lookup| mariadb
        api1 & api2 -->|Publish: reviews.created<br/>catalog.changed / catalog.refresh| mq
        mq -->|Consume Prefetch=5| worker1 & worker2
        worker1 & worker2 -->|Upsert Idempotente| mongo
        worker1 & worker2 -->|Cache Warm-up & Invalidation| redis
    end
```

---

## 1.1 Topología del Clúster K3s en 2 Computadoras (1 Nodo por Computadora)

Para cumplir con el requerimiento de trabajo en equipo (**un nodo del clúster en cada computadora**), se aprovisionaron dos máquinas virtuales con **Ubuntu Server 26.04.1 LTS (Kernel 7.0.0-44-generic)** sobre VirtualBox, interconectadas mediante una red privada virtual de malla (**Tailscale Mesh VPN** sobre la interfaz `tailscale0`) y orquestadas con **K3s `v1.37.2+k3s1`**:

| Computadora / Integrante | Nombre del Nodo | Rol en Kubernetes (`K3s`) | IP de Clúster (`tailscale0`) | Runtime de Contenedores |
| :--- | :--- | :--- | :---: | :--- |
| **Computadora 1** (Juan Emilio Perez Porthoz) | **`pc1-master`** | `control-plane, master` + Worker | `100.97.24.84` | `containerd://2.3.7-k3s1` |
| **Computadora 2** (Jade Mabel Juarez Arvizu) | **`pc2-worker`** | `worker` (`k3s-agent`) | `100.69.129.58` | `containerd://2.3.7-k3s1` |

### Evidencia 1: Inicialización del Nodo Maestro (`pc1-master`) y Unión de los 2 Nodos en Estado `Ready`
En la Computadora 1 se inicializó el plano de control de K3s anunciando la IP `100.97.24.84` sobre la interfaz `tailscale0`. La verificación con `tailscale status` y `sudo kubectl get nodes -o wide` confirma ambos nodos activos y saludables (`Ready`):

![Clúster K3s de 2 Nodos Ready](./docs/k3s_migration/01_k3s_cluster_2_nodes_ready.jpg)

### Evidencia 2: Unión de la Computadora 2 (`pc2-worker`) al Clúster K3s
En la Computadora 2 (`mabb@pc2-worker`) se ejecutó la unión del agente de K3s apuntando al servidor maestro `K3S_URL=https://100.97.24.84:6443/` con `--node-ip 100.69.129.58 --flannel-iface tailscale0`:

![Computadora 2 pc2-worker uniéndose a K3s](./docs/k3s_migration/02_pc2_worker_join_k3s.png)

---

## 1.2 Fase 0 y Fase 1: Imágenes No-Root, Sondas Kubernetes e IaC con Terraform

1. **Contenedores No-Root y Sondas de Salud (`/healthz` y `/readyz`):**
   - Se actualizaron [`web/Dockerfile`](./web/Dockerfile) (`nginxinc/nginx-unprivileged:1.27-alpine`), [`application/Dockerfile`](./application/Dockerfile) (`USER node`) y [`worker/Dockerfile`](./worker/Dockerfile) (`USER node`).
   - Se implementaron los endpoints `GET /healthz` (*Liveness Probe*) y `GET /readyz` (*Readiness Probe*) tanto en la API ([`application/index.js`](./application/index.js)) como en el consumidor de colas ([`worker/index.js`](./worker/index.js)).
2. **Importación de Imágenes en el Runtime `containerd` de K3s:**
   Se compilaron e importaron las imágenes `ghcr.io/tuxtter/mini-imdb-web:latest`, `ghcr.io/tuxtter/mini-imdb-api:latest` y `ghcr.io/tuxtter/mini-imdb-worker:latest` directamente en el runtime de K3s en ambos nodos:

![Importación de Imágenes en K3s containerd](./docs/k3s_migration/14_k3s_ctr_images_import.png)

3. **Infraestructura como Código con Terraform (`infra/terraform/`):**
   Se definieron los archivos declarativos [`infra/terraform/main.tf`](./infra/terraform/main.tf), [`infra/terraform/variables.tf`](./infra/terraform/variables.tf) y [`infra/terraform/outputs.tf`](./infra/terraform/outputs.tf) registrando la topología de los nodos `pc1-master` (`100.97.24.84`) y `pc2-worker` (`100.69.129.58`) y el aprovisionamiento del namespace `mini-imdb`.

---

## 1.3 Fase 2: Despliegue de Workloads en Kubernetes, Traefik Ingress y Autoescalado (HPA)

El despliegue declarativo se realizó mediante **Kustomize** ([`deploy/base/`](./deploy/base/) y [`deploy/overlays/dev/`](./deploy/overlays/dev/)), reemplazando los contenedores manuales de HAProxy y Keepalived por servicios nativos de Kubernetes y el controlador **Traefik Ingress** integrado en K3s:

### Evidencia 3: Aplicación Declarativa de Manifiestos con Kustomize (`kubectl apply -k deploy/overlays/dev`)
Se crearon automáticamente el `Namespace`, `ConfigMap`, `Secret`, 6 `Services`, 3 `Deployments` (`web`, `api`, `worker`), 4 `StatefulSets` (`database-lb`, `mongodb`, `rabbitmq`, `redis-master`), `PodDisruptionBudget`, 3 `HorizontalPodAutoscalers`, `Ingress` y `NetworkPolicy`:

![Aplicación de Manifiestos Kustomize en K3s](./docs/k3s_migration/15_kustomize_apply_overlays_dev.png)

### Evidencia 4: Distribución Multi-Nodo de los 10 Pods en `1/1 Running` entre `pc1-master` y `pc2-worker`
Gracias a las reglas de `topologySpreadConstraints` (`topologyKey: kubernetes.io/hostname`), Kubernetes distribuyó las réplicas de los microservicios entre **Computadora 1 (`pc1-master`)** y **Computadora 2 (`pc2-worker`)**, alcanzando el estado `1/1 Running` con `0` reinicios en los 10 pods del namespace `mini-imdb`:

![10 Pods 1/1 Running distribuidos entre pc1-master y pc2-worker](./docs/k3s_migration/03_k3s_pods_distributed_2_nodes.png)

### Evidencia 5: Servicios ClusterIP, Traefik Ingress (`100.97.24.84:80`) y Autoescaladores (`HPA`) Activos
El comando `sudo kubectl get svc,ingress,hpa,networkpolicy -n mini-imdb` confirma la creación de todos los servicios internos, el Ingress de Traefik escuchando en el puerto 80 y los 3 autoescaladores horizontales (`api-hpa`, `web-hpa`, `worker-hpa`) monitoreando el consumo real de CPU (`4%/70%`, `2%/75%`, `3%/75%`):

![Services, Traefik Ingress y HorizontalPodAutoscalers en K3s](./docs/k3s_migration/04_k3s_services_ingress_hpa.png)

---

## 1.4 Fase 3: Arquitectura Orientada a Eventos con RabbitMQ y Microservicio `worker/`

Se implementaron los **3 casos de uso de colas de mensajes** especificados en `PLATFORM-MIGRATION-PLAN.md` conectando [`application/index.js`](./application/index.js) (productor) y [`worker/index.js`](./worker/index.js) (consumidor) a través de **RabbitMQ 3.13**:

1. **Caso de Uso 1 — Escritura Asíncrona de Reseñas (`reviews.created` + `reviews.dlq`):**
   - `POST /api/movies/:code/reviews` valida el payload y la existencia de la película en MariaDB, asigna un `idempotencyKey` único y publica un mensaje persistente en la cola durable `reviews.created`, respondiendo de forma no bloqueante (`HTTP 202 Accepted`).
   - El microservicio `worker/` consume `reviews.created` con `prefetch(5)` y persiste la reseña en MongoDB mediante `updateOne({ idempotencyKey }, { $setOnInsert: ... }, { upsert: true })`. Si ocurren errores transitorios, aplica hasta 3 reintentos con *exponential backoff*; si falla definitivamente, enruta el mensaje a la Dead-Letter Queue (`reviews.dlq`).
2. **Caso de Uso 2 — Invalidación de Caché por Eventos (`catalog.changed`):**
   - `POST /api/cache/clear` publica un mensaje de invalidación en la cola `catalog.changed` para que el worker elimine de manera acotada la llave `imdb:movies:top` en Redis.
3. **Caso de Uso 3 — Precalentamiento de Caché y Protección contra *Cache Stampede* (`catalog.refresh` + Redis Lock):**
   - Ante un *cache miss* concurrente en `GET /api/movies/top`, la API adquiere un candado distribuido en Redis (`SET imdb:movies:top:lock 1 NX EX 5`) para que una sola consulta golpee a MariaDB mientras las peticiones concurrentes esperan la caché caliente, y el worker procesa `catalog.refresh` en segundo plano.

### Evidencia 6: Portal de Administración de RabbitMQ Expuesto desde Kubernetes
Acceso a la consola de administración del pod `rabbitmq-0` (`rabbit@rabbitmq-0.rabbitmq.mini-imdb.svc.cluster.local`):

![Login de RabbitMQ Management](./docs/k3s_migration/05_rabbitmq_login.png)

### Evidencia 7: Resumen General (`Overview`) del Broker RabbitMQ en el Clúster
El panel `Overview` muestra **4 conexiones activas**, **4 canales**, **7 exchanges**, **4 colas durables** y **6 consumidores activos** correspondientes a las réplicas de `api` y `worker`:

![RabbitMQ Overview en Kubernetes](./docs/k3s_migration/06_rabbitmq_overview.png)

### Evidencia 8: Métricas de Recursos del Nodo `rabbit@rabbitmq-0` (Memoria Optimizada)
El nodo RabbitMQ consume únicamente **153 MiB de RAM** (muy por debajo del límite configurado), garantizando estabilidad en las 2 laptops del equipo:

![Métricas del Nodo RabbitMQ en Kubernetes](./docs/k3s_migration/07_rabbitmq_nodes_metrics.png)

### Evidencia 9: Las 4 Colas Durables (`catalog.changed`, `catalog.refresh`, `reviews.created`, `reviews.dlq`)
En la pestaña **Queues and Streams** se verifica la creación de las 4 colas durables (`D`) en estado `running`, incluyendo las políticas de *Dead-Letter Exchange* (`DLX`) y *Dead-Letter Routing Key* (`DLK`) activas sobre `reviews.created`:

![Colas Durables y Dead-Letter Queue en RabbitMQ](./docs/k3s_migration/09_rabbitmq_queues_and_dlq.png)

### Evidencia 10: Conexiones AMQP 0-9-1 desde los Pods del Clúster (`10.42.0.x`)
En la pestaña **Connections** se observan las conexiones TCP/AMQP establecidas desde las IPs internas de la red Flannel de Kubernetes (`10.42.0.40`, `10.42.0.44`, `10.42.0.45`, `10.42.0.46`):

![Conexiones AMQP de los Pods en RabbitMQ](./docs/k3s_migration/08_rabbitmq_connections.png)

### Evidencia 11: Canales AMQP con Control de Flujo (`Prefetch: 5`) y Exchanges
Las pestañas **Channels** y **Exchanges** confirman los canales de publicación de la API y los canales de consumo del Worker con `Prefetch: 5`:

![Canales AMQP con Prefetch en RabbitMQ](./docs/k3s_migration/10_rabbitmq_channels_prefetch.png)
![Exchanges en RabbitMQ](./docs/k3s_migration/11_rabbitmq_exchanges.png)

---

## 1.5 Fase 4 y Fase 6: Pipeline CI/CD (GitHub Actions) y Trazabilidad W3C

- **CI/CD con GitHub Actions ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)):** Valida automáticamente en cada `push` la sintaxis de Node.js 22 (`application/index.js`, `application/telemetry.js`, `worker/index.js`), el formato y validez de Terraform (`terraform fmt -check`, `terraform validate`), el renderizado de manifiestos de Kustomize (`kubectl kustomize deploy/overlays/dev`) y la construcción de las 3 imágenes Docker (`web`, `api`, `worker`).
- **Trazabilidad Distribuida W3C ([`application/telemetry.js`](./application/telemetry.js)):** Implementa la generación y propagación ligera del estándar OpenTelemetry W3C Trace Context (`traceparent: 00-<traceId>-<spanId>-01`) a través de las respuestas HTTP y las cabeceras de los mensajes publicados en RabbitMQ, manteniendo además la compatibilidad con `X-Request-Trace` y **Nagios** ([`nagios/architecture.cfg`](./nagios/architecture.cfg)) para monitoreo externo de caja negra.

---

# 2. ENTREGABLE 2: Estructura del Repositorio del Proyecto y Código Actualizado

El repositorio sigue la estructura modular propuesta en `PLATFORM-MIGRATION-PLAN.md`:

```text
├── .github/workflows/
│   └── ci.yml                          # Fase 4: Pipeline CI/CD (Node.js, Terraform, Kustomize, Docker Build)
├── application/
│   ├── Dockerfile                      # Fase 0: Imagen Node 22 Alpine no-root
│   ├── index.js                        # API REST v2.2 con /healthz, /readyz, RabbitMQ Publisher y Stampede Lock
│   ├── init-db.js                      # Inicializador de catálogo y reseñas
│   ├── package.json                    # Dependencias: amqplib, mongodb, mysql2, redis
│   └── telemetry.js                    # Fase 6: Propagación de contexto de traza W3C (traceparent)
├── worker/
│   ├── Dockerfile                      # Fase 0/3: Imagen Node 22 Alpine no-root para consumidor de colas
│   ├── index.js                        # Fase 3: Consumidor RabbitMQ (reviews.created, DLQ, catalog.changed/refresh)
│   └── package.json                    # Dependencias del worker
├── web/
│   ├── Dockerfile                      # Fase 0: Imagen Nginx unprivileged no-root con /healthz
│   ├── nginx-k8s.conf                  # Configuración Nginx para Service Discovery de Kubernetes (api-service:8080)
│   ├── nginx.conf                      # Configuración Nginx para entorno local Docker Compose
│   ├── catalog.js / catalog.css        # Frontend e inspector de trazas
│   └── site1..3/index.html             # Vistas web
├── deploy/
│   ├── base/
│   │   ├── namespace-config.yaml       # Namespace mini-imdb, ConfigMap y Secret
│   │   ├── data-tier.yaml              # StatefulSets y Services de RabbitMQ, Redis, MongoDB y MariaDB
│   │   ├── api-deployment.yaml         # Deployment API (topologySpreadConstraints), Service, HPA y PDB
│   │   ├── worker-deployment.yaml      # Deployment Worker (topologySpreadConstraints) y HPA
│   │   ├── web-deployment.yaml         # Deployment Web (topologySpreadConstraints), Service y HPA
│   │   ├── ingress-networkpolicy.yaml  # Traefik Ingress y aislamiento de red
│   │   └── kustomization.yaml          # Kustomize base
│   └── overlays/dev/
│       └── kustomization.yaml          # Overlay de desarrollo para el clúster K3s
├── infra/terraform/
│   ├── main.tf                         # Fase 1: Proveedores Kubernetes/Helm y recursos de clúster
│   ├── variables.tf                    # Definición de los 2 nodos del equipo (pc1-master y pc2-worker)
│   └── outputs.tf                      # Salidas de topología de K3s
├── scripts/
│   ├── load_test.py                    # Suite de pruebas de desempeño y concurrencia
│   ├── failover_test.py                # Orquestador de pruebas de failover y disponibilidad
│   └── chaos_monkey.py                 # Suite de Ingeniería del Caos
├── docs/k3s_migration/                 # 15 capturas de pantalla de evidencia de la implementación en K3s
├── MIGRATION-DOCUMENTATION.md          # Guía técnica detallada del despliegue en 2 computadoras
└── docker-compose.yml                  # Entorno local preservado (actualizado con rabbitmq y worker)
```

---

# 3. ENTREGABLE 3: Resultados de las Pruebas de Desempeño y Autocuración en Kubernetes

## 3.1 Prueba de Desempeño bajo Alta Concurrencia (`scripts/load_test.py`) y Consumo en `worker/`

Se ejecutó la suite [`scripts/load_test.py`](./scripts/load_test.py) directamente sobre el Ingress de Traefik del clúster K3s con **1,000 peticiones y 30 hilos concurrentes**, verificando también los logs de las réplicas del microservicio `worker` conectadas a RabbitMQ:

![Logs del Worker y Resultados de Prueba de Desempeño en K3s](./docs/k3s_migration/12_load_test_and_worker_logs.png)

### Tabla Resumen de Métricas Obtenidas en el Clúster K3s

| Métrica Evaluada | Resultado Obtenido en K3s | Objetivo / SLO | Estado |
| :--- | :---: | :---: | :---: |
| **Total de Peticiones Ejecutadas** | `1,000 peticiones` | 1,000 | ✅ Cumplido |
| **Nivel de Concurrencia** | `30 hilos simultáneos` | 30 | ✅ Cumplido |
| **Tiempo Total Transcurrido** | **`2.47 segundos`** | < 5.0 s | ✅ Excelente |
| **Rendimiento (Throughput)** | **`404.05 peticiones/seg (RPS)`** | > 250 RPS | ✅ Superado (+61%) |
| **Tasa de Éxito (HTTP 200 / 202)** | **`1,000 (100.0%)`** | >= 99.9% | ✅ 0% Errores |
| **Latencia Media** | **`64.21 ms`** | < 100 ms | ✅ Cumplido |
| **Latencia Mediana (`p50`)** | **`57.14 ms`** | < 80 ms | ✅ Cumplido |
| **Latencia Percentil 95 (`p95`)** | **`132.00 ms`** | < 200 ms | ✅ Cumplido |
| **Latencia Percentil 99 (`p99`)** | **`174.93 ms`** | < 300 ms | ✅ Cumplido |

---

## 3.2 Prueba de Autocuración (*Self-Healing*) y Failover de Nodos en Kubernetes

Para validar la resiliencia de Kubernetes frente a la caída simultánea de pods y la desconexión de un nodo del clúster:
1. Se eliminaron en caliente todas las réplicas del servicio de API mediante `sudo kubectl delete pod -n mini-imdb -l app=api`.
2. Asimismo, ante el apagado del nodo secundario, el plano de control de K3s reprogramó y levantó automáticamente las réplicas faltantes en `pc1-master` (`api-5f74b64d46-9ln72` y `api-5f74b64d46-g78gn`), alcanzando nuevamente el estado **`1/1 Running` en menos de 32 segundos** con **10 de 10 pods operativos**:

![Prueba de Autocuración y Failover de Pods en Kubernetes](./docs/k3s_migration/13_k3s_failover_self_healing.png)

---

## 3.3 Conclusiones de la Migración

1. **Despliegue Multi-Nodo Real en Equipo:** Se demostró la operación de un clúster K3s distribuido entre **2 computadoras físicas independientes** (`pc1-master` en `100.97.24.84` y `pc2-worker` en `100.69.129.58`) unidas por Tailscale, repartiendo cargas de trabajo mediante `topologySpreadConstraints`.
2. **Desacoplamiento Asíncrono con RabbitMQ:** La introducción del broker RabbitMQ y el microservicio `worker/` permitió desacoplar las escrituras de reseñas (`reviews.created` + `reviews.dlq`) y la gestión de caché (`catalog.changed` y `catalog.refresh`), protegiendo a MariaDB y MongoDB contra picos de tráfico y *cache stampedes*.
3. **Alto Rendimiento y Autocuración:** El clúster K3s alcanzó un rendimiento sostenido de **404.05 RPS** con **100% de disponibilidad** y latencia `p95` de **132.00 ms**, superando los 336.18 RPS de la arquitectura previa basada únicamente en Docker Compose y recuperándose de forma autónoma ante la eliminación de pods.
