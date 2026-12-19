package org.datamcp.gateway.client;

public record DataMcpProperties(
    String pythonBaseUrl,
    long requestTimeoutMs,
    String internalAuthToken
) {
}
