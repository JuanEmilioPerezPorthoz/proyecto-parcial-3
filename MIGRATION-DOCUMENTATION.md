# Documentación Técnica de Implementación: `PLATFORM-MIGRATION-PLAN.md`

> **Autores:**  
> - Juan Emilio Perez Porthoz (`pc1-master` — `100.97.24.84`)  
> - Jade Mabel Juarez Arvizu (`pc2-worker` — `100.69.129.58`)  

Este documento complementa el [`README.md`](./README.md) principal detallando las decisiones técnicas, la arquitectura implementada en las 2 computadoras del equipo y las evidencias de ejecución del plan de migración a Kubernetes (`K3s`), colas de mensajes (`RabbitMQ`), IaC (`Terraform`) y `CI/CD`.

---

## 1. Decisiones Tecnológicas Implementadas

| Área | Tecnología | Implementación en el Proyecto |
| :--- | :--- | :--- |
| **Clúster Multi-Nodo** | **K3s `v1.37.2+k3s1`** (2 Nodos en VirtualBox + Tailscale) | `pc1-master` (`100.97.24.84`, Control-Plane + Worker) y `pc2-worker` (`100.69.129.58`, Worker Agent) unidos sobre la interfaz `tailscale0`. |
| **IaC** | **Terraform** | Módulos y recursos declarativos en [`infra/terraform/`](./infra/terraform/) (`main.tf`, `variables.tf`, `outputs.tf`). |
| **Workloads & Ingress** | **Kustomize + Traefik Ingress + HPA** | Manifiestos en [`deploy/base/`](./deploy/base/) y [`deploy/overlays/dev/`](./deploy/overlays/dev/) con `topologySpreadConstraints`, `PodDisruptionBudget` y `HorizontalPodAutoscaler`. |
| **Colas Asíncronas** | **RabbitMQ 3.13 + Microservicio `worker/`** | Colas durables `reviews.created`, `reviews.dlq`, `catalog.changed` y `catalog.refresh` consumidas por [`worker/index.js`](./worker/index.js). |
| **CI/CD** | **GitHub Actions** | Pipeline automatizado en [`.github/workflows/ci.yml`](./.github/workflows/ci.yml). |
| **Observabilidad** | **W3C Trace Context (`traceparent`) + Nagios** | Propagación de trazas en [`application/telemetry.js`](./application/telemetry.js) y monitoreo externo en [`nagios/architecture.cfg`](./nagios/architecture.cfg). |

---

## 2. Galería Completa de Evidencias de Implementación (15 Capturas)

1. **Unión de los 2 Nodos (`pc1-master` y `pc2-worker`) en el Clúster K3s (`Ready`):**
   ![Clúster K3s 2 Nodos](./docs/k3s_migration/01_k3s_cluster_2_nodes_ready.jpg)
2. **Registro del Agente K3s en la Computadora 2 (`pc2-worker`):**
   ![Unión de pc2-worker](./docs/k3s_migration/02_pc2_worker_join_k3s.png)
3. **Importación de las 3 Imágenes (`web`, `api`, `worker`) en `containerd` de K3s:**
   ![Importación de Imágenes en K3s](./docs/k3s_migration/14_k3s_ctr_images_import.png)
4. **Despliegue Declarativo con Kustomize (`kubectl apply -k deploy/overlays/dev`):**
   ![Despliegue Kustomize](./docs/k3s_migration/15_kustomize_apply_overlays_dev.png)
5. **10 Pods en Estado `1/1 Running` Distribuidos entre Computadora 1 y Computadora 2:**
   ![Pods Distribuidos en 2 Nodos](./docs/k3s_migration/03_k3s_pods_distributed_2_nodes.png)
6. **Servicios ClusterIP, Traefik Ingress y Autoescaladores Horizontales (`HPA`):**
   ![Servicios, Ingress y HPA](./docs/k3s_migration/04_k3s_services_ingress_hpa.png)
7. **Acceso a RabbitMQ Management en el Clúster:**
   ![Login RabbitMQ](./docs/k3s_migration/05_rabbitmq_login.png)
8. **Vista General (`Overview`) de RabbitMQ con 6 Consumidores Activos:**
   ![Overview RabbitMQ](./docs/k3s_migration/06_rabbitmq_overview.png)
9. **Métricas de Memoria y Descriptores del Nodo `rabbit@rabbitmq-0`:**
   ![Métricas Nodo RabbitMQ](./docs/k3s_migration/07_rabbitmq_nodes_metrics.png)
10. **Conexiones AMQP Activas desde los Pods de Kubernetes (`10.42.0.x`):**
    ![Conexiones RabbitMQ](./docs/k3s_migration/08_rabbitmq_connections.png)
11. **Colas Durables (`reviews.created`, `reviews.dlq`, `catalog.changed`, `catalog.refresh`):**
    ![Colas RabbitMQ](./docs/k3s_migration/09_rabbitmq_queues_and_dlq.png)
12. **Canales AMQP con `Prefetch: 5`:**
    ![Canales RabbitMQ](./docs/k3s_migration/10_rabbitmq_channels_prefetch.png)
13. **Exchanges Configurados en RabbitMQ:**
    ![Exchanges RabbitMQ](./docs/k3s_migration/11_rabbitmq_exchanges.png)
14. **Resultados de las Pruebas de Desempeño (`404.05 RPS`, `100% Éxito`) y Logs del Worker:**
    ![Pruebas de Desempeño y Worker](./docs/k3s_migration/12_load_test_and_worker_logs.png)
15. **Prueba de Autocuración (*Self-Healing*) y Recreación Automática de Pods en K3s:**
    ![Autocuración de Pods en K3s](./docs/k3s_migration/13_k3s_failover_self_healing.png)
