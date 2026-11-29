output "cluster_topology" {
  description = "Topología de los 2 nodos de K3s en las computadoras del equipo"
  value       = local.cluster_nodes
}

output "deployed_namespace" {
  description = "Namespace aprovisionado en Kubernetes"
  value       = kubernetes_namespace.mini_imdb.metadata[0].name
}
