import dgram from 'dgram';

export interface SendTransferHandler {
    clientTransferKey: string;
    handleMessage(message: Buffer, remoteInfo: dgram.RemoteInfo): void;
}

const sendTransfers = new Map<string, SendTransferHandler>();

export const clientTransferKey = (address: string, port: number): string => {
    return `${address}:${port}`;
};

export const registerSendTransfer = (handler: SendTransferHandler): void => {
    sendTransfers.set(handler.clientTransferKey, handler);
};

export const unregisterSendTransfer = (handler: SendTransferHandler): void => {
    sendTransfers.delete(handler.clientTransferKey);
};

/** Route an incoming datagram to an in-progress upload on the listening socket. */
export const dispatchToSendTransfer = (message: Buffer, remoteInfo: dgram.RemoteInfo): boolean => {
    const handler = sendTransfers.get(clientTransferKey(remoteInfo.address, remoteInfo.port));
    if (handler === undefined){
        return false;
    }
    handler.handleMessage(message, remoteInfo);
    return true;
};
