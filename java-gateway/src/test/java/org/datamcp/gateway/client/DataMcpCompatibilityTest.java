package org.datamcp.gateway.client;

import org.junit.jupiter.api.Test;
import org.springframework.mock.env.MockEnvironment;
import static org.junit.jupiter.api.Assertions.*;

class DataMcpCompatibilityTest {
    @Test
    void oldAndNewPropertiesResolveIdentically() {
        DataMcpClientConfig config = new DataMcpClientConfig();
        MockEnvironment legacy = new MockEnvironment().withProperty("ksher.data-mcp.request-timeout-ms", "1234");
        MockEnvironment current = new MockEnvironment().withProperty("data-mcp.gateway.request-timeout-ms", "1234");
        assertEquals(config.dataMcpProperties(legacy), config.dataMcpProperties(current));
        current.withProperty("ksher.data-mcp.request-timeout-ms", "5678");
        assertThrows(IllegalStateException.class, () -> config.dataMcpProperties(current));
    }
}
