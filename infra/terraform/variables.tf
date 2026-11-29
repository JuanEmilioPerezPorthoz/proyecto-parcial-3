variable "kubeconfig_path" {
  description = "Ruta al archivo kubeconfig del clúster K3s"
  type        = string
  default     = "~/.kube/config"
}

variable "environment" {
  description = "Entorno de despliegue (dev o prod)"
  type        = string
  default     = "dev"
}

variable "namespace" {
  description = "Namespace principal en K3s"
  type        = string
  default     = "mini-imdb"
}

variable "node1_hostname" {
  description = "Nombre de host de la Computadora 1 (K3s Server / Master)"
  type        = string
  default     = "pc1-k3s-master"
}

variable "node1_ip" {
  description = "IP LAN o Tailscale de la Computadora 1"
  type        = string
  default     = "100.64.0.1"
}

variable "node2_hostname" {
  description = "Nombre de host de la Computadora 2 (K3s Agent / Worker)"
  type        = string
  default     = "pc2-k3s-worker"
}

variable "node2_ip" {
  description = "IP LAN o Tailscale de la Computadora 2"
  type        = string
  default     = "100.64.0.2"
}
