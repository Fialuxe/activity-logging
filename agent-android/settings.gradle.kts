// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

pluginManagement {
    repositories {
        google()
        // Google's mirror of Maven Central, which turns shared build
        // machines away with HTTP 429. Central itself stays the fallback.
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
    }
}
rootProject.name = "agent-android"
include(":app")
