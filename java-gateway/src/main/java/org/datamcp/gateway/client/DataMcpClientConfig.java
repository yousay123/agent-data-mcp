package org.datamcp.gateway.client;

import java.time.Duration;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;
import org.springframework.http.client.reactive.ReactorClientHttpConnector;
import org.springframework.web.reactive.function.client.WebClient;
import reactor.netty.http.client.HttpClient;

@Configuration
public class DataMcpClientConfig {
    @Bean
    DataMcpProperties dataMcpProperties(Environment env) {
        return new DataMcpProperties(
            setting(env, "python-base-url", "PYTHON_DATA_MCP_BASE_URL", "http://127.0.0.1:8765"),
            Long.parseLong(setting(env, "request-timeout-ms", "PYTHON_DATA_MCP_TIMEOUT_MS", "65000")),
            setting(env, "internal-auth-token", "DATA_MCP_INTERNAL_AUTH_TOKEN", "")
        );
    }

    private static String setting(Environment env, String field, String envName, String defaultValue) {
        String current = env.getProperty("data-mcp.gateway." + field);
        String legacy = env.getProperty("ksher.data-mcp." + field);
        if (current != null && legacy != null && !current.equals(legacy)) {
            throw new IllegalStateException("Conflicting Data MCP gateway settings for " + field);
        }
        if (current != null) return current;
        if (legacy != null) return legacy;
        return env.getProperty(envName, defaultValue);
    }

    @Bean
    WebClient dataMcpWebClient(DataMcpProperties properties) {
        HttpClient httpClient = HttpClient.create()
            .responseTimeout(Duration.ofMillis(properties.requestTimeoutMs()));
        return WebClient.builder()
            .baseUrl(properties.pythonBaseUrl())
            .clientConnector(new ReactorClientHttpConnector(httpClient))
            .build();
    }
}
