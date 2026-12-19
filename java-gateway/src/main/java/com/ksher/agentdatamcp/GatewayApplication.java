package com.ksher.agentdatamcp;

/** Compatibility entry point for existing process launchers. */
public final class GatewayApplication {
    private GatewayApplication() {}

    public static void main(String[] args) {
        org.datamcp.gateway.GatewayApplication.main(args);
    }
}
