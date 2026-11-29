variable "kubeconfig_path" {
  description = "Ruta al archivo kubeconfig del clúster K3s"
  type        = string
  default     = "/etc/rancher/k3s/k3s.yaml"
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
  description = "Nombre de host de la Computadora 1 (K3s Server / Control-Plane)"
  type        = string
  default     = "pc1-master"
}

variable "node1_ip" {
  description = "IP Tailscale de la Computadora 1 (pc1-master)"
  type        = string
  default     = "100.97.24.84"
}

variable "node2_hostname" {
  description = "Nombre de host de la Computadora 2 (K3s Agent / Worker)"
  type        = string
  default     = "pc2-worker"
}

variable "node2_ip" {
  description = "IP Tailscale de la Computadora 2 (pc2-worker)"
  type        = string
  default     = "100.69.129.58"
}
