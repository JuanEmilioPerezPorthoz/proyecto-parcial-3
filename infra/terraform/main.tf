terraform {
  required_version = ">= 1.5.0"
  required_providers {
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.30"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.13"
    }
  }
}

provider "kubernetes" {
  config_path = var.kubeconfig_path
}

provider "helm" {
  kubernetes {
    config_path = var.kubeconfig_path
  }
}

# Inventario declarativo de los nodos del clúster K3s (1 nodo en cada computadora del equipo)
locals {
  cluster_nodes = {
    node1 = {
      hostname = var.node1_hostname
      ip       = var.node1_ip
      role     = "control-plane,master"
    }
    node2 = {
      hostname = var.node2_hostname
      ip       = var.node2_ip
      role     = "worker"
    }
  }
}

resource "kubernetes_namespace" "mini_imdb" {
  metadata {
    name = var.namespace
    labels = {
      "app.kubernetes.io/managed-by" = "terraform"
      "environment"                  = var.environment
    }
  }
}
