import dgram from 'dgram';
import path from 'path';
import fs from 'fs';
import { ACKS, MESSAGES } from '../common/constants';
import UDPHeader from '../common/udpHeader';
import { performance } from 'perf_hooks';
import { sleep, timeInterval } from '../common/utilities';
import { SETTINGS } from '../../settings';
import { fileData, fileXfer, message, promiseResolver } from '../common/interfaces';
import { Logger } from '../common/logger';
import { clear } from 'console';
import { LOGLEVEL } from '../app';
import { clientTransferKey, registerSendTransfer, unregisterSendTransfer } from '../common/sendTransfers';


// This class contains a "connection" with a peer 
// via an "outgoing" UDP socket, and associates 
// the replies within itself

const CONSECUTIVE_FULL_WINDOW_DOUBLE = 50;  // If we get this many consecutive 100% windows after a timeout, we enable double again.
const MANIFEST_RETRY_LIMIT = 3;
const WINDOW_RETRY_LIMIT = 8;

export default class RequestHandler {
    
    // Essentials for comms with another peer
    public peerAddress: string;
    public peerPort: number;
    public socket: dgram.Socket;
    public folderRoot: string;
    public sendMode: boolean;
    
    // Essentials for sending a file
    public fileData: fileData;
    public fileXfer: fileXfer;
    
    // Essentials for requesting a file
    public timeout: null | NodeJS.Timeout;
    public request: null | message;
    public recvMessages: message[]; // The packets received w/ file data
    public recvWindow: message[]; // The packets for the current window
    public recvWindowExpected: number; // Number of packets expected in current window
    public totalExpected: number; // Total number of packets expected for this file
    public receivedPackets: Set<number>; // Unique packet numbers received for current download
    public windowRetryCount: number; // RETRY ACKs sent for the current window
    public finalPort: boolean; // When false, set peerPort from first reply (legacy ephemeral senders)
    public clientTransferKey: string; // Map key for uploads on the listening socket
    public ownsSocket: boolean;

    // For manifest requests
    public attemptCount: number;
    
    // Related to timeouts
    public timedOut: boolean;
    public timeoutSuccessCounter: number;
    
    // For timing
    public sentAt: number;
    public recvAt: number;
    public pingInterval: timeInterval;
    
    // Juggling promises
    public pingResolver: promiseResolver;
    public dataResolver: promiseResolver;
    
    //Log
    public log: Logger;
    
    constructor(peerAddress: string, peerPort: number, folderRoot: string, request: null | message, replySocket: dgram.Socket | null = null){
        this.peerAddress = peerAddress;
        this.peerPort = peerPort;
        this.folderRoot = folderRoot;
        this.finalPort = true;
        this.sendMode = false;
        this.clientTransferKey = '';
        this.ownsSocket = replySocket === null;
        this.log = new Logger(LOGLEVEL);
        this.attemptCount = 0;
        
        if (replySocket !== null){
            this.socket = replySocket;
        } else {
            this.socket = dgram.createSocket('udp4');
            this.socket.on('message', this.handleMessage.bind(this));
        }
        
        // The stuff about the file we need to send
        this.fileData = {
            totalPackets: 0,
            fullPackets: 0,
            leftoverSize: 0,
            file: Buffer.alloc(0),
        };
        
        // The current transfer status / info
        this.fileXfer = {
            windowSize: 0,
            packetPosition: 0,
            messageNumber: 0,
            lastWindowSize: 0,
        };
        
        // The peer recv stuffs
        
        this.request = null; // Null initially, if we have it set at the end
        
        //Timing
        this.sentAt = 0;
        this.recvAt = 0;
        this.timeout = null;
        this.timedOut = false;
        this.timeoutSuccessCounter = 0;
        this.pingInterval = new timeInterval();
        
        // Window stuffs
        this.recvMessages = [];
        this.recvWindow = [];
        this.recvWindowExpected = -1;
        this.totalExpected = -1;
        this.receivedPackets = new Set();
        this.windowRetryCount = 0;
        
        // Seed resolvers with empty functions
        this.pingResolver = {
            resolve: () => {},
            reject: () => {},
        };
        
        this.dataResolver = {
            resolve: () => {},
            reject: () => {},
        };       
        
        
        // If it was seeded with a received request on listening port
        // add it here, and then handle it accordingly.
        // But if we make the request, then we probably dont need this? TBD
        if (request !== null){
            this.log.debug(`Seeding requestHandler with request`);
            this.sendMode = true;
            this.request = request;
            this.clientTransferKey = clientTransferKey(peerAddress, peerPort);
            if (replySocket !== null){
                registerSendTransfer(this);
            }
            this.handleFileDownload();
        }
    }

    cleanupSendTransfer = (): void => {
        if (this.sendMode && this.clientTransferKey !== ''){
            unregisterSendTransfer(this);
            this.clientTransferKey = '';
        }
    };

    /** Scale with paced sender so a full window can arrive before we time out. */
    recvTimeoutMs = (): number => {
        const pacedWindowMs = this.recvWindowExpected * SETTINGS.SEND_INTERVAL_TIME;
        return Math.max(SETTINGS.PEER_RECV_TIMEOUT, pacedWindowMs + 1000);
    }
    
    handleMessage(message: Buffer, remoteInfo: dgram.RemoteInfo){
        
        this.log.trace(`Incoming message from ${remoteInfo.address}:${remoteInfo.port}`);
        
        // Try and parse first 10 bytes into the header
        const messageHeader = UDPHeader.fromBinary(message.slice(0, 10));
        
        /**
        * Messages to handle:
        * 
        * ACK
        * If we are sending a file to someone, then their ACK which controls the rate
        * Only handled if this request is responding to a file download message
        * 
        * FILE_DATA
        * If we had requested a file, then the incoming data from the peer (acting as a server)
        * If the sender uses a separate ephemeral socket, update peerPort from the first reply.
        * 
        */
        
        if (this.request === null){
            this.log.error(`Received a message while request is null! Ignoring`);
            return;
        }
        
        if (this.sendMode === false && this.request.header.messageNumber + 1 !== messageHeader.messageNumber){
            this.log.warn(`Received message for some other request. Ignoring...`);
            return;
        }
        
        // Acting as server
        if (messageHeader.messageType === MESSAGES.ACK){
            this.log.trace(`Received an ACK`);
            this.handleAck(message, messageHeader, remoteInfo);
        }
        
        // Acting as client
        if (messageHeader.messageType === MESSAGES.FILE_DOWNLOAD_CONTENTS){
            this.log.trace(`Received file data`);
            this.handleFileResponse(message, messageHeader, remoteInfo);
        }

        if (messageHeader.messageType === MESSAGES.FILE_DOWNLOAD_NOT_FOUND){
            this.log.warn(`Remote peer did not have file ${this.request.payload.toString()}. Rejecting...`);
            this.dataResolver.reject();

            if (this.timeout){
                clearTimeout(this.timeout);
            }

            //TODO: Can destroy this to free resources?
        }

        if (messageHeader.messageType === MESSAGES.MANIFEST_RESPONSE){
            this.log.trace(`Received manifest`);
            this.handleManifestResponse(message.slice(10, 10 + messageHeader.dataLength));
        }
    }
    
    // Acting as server
    handleAck(message: Buffer, messageHeader: UDPHeader, remoteInfo: dgram.RemoteInfo){
        
        // TODO: ACK for window retransmission?
        
        let multiplier = 1;
        
        if (messageHeader.ACKS_VALUE === ACKS.RETRY){
            this.log.trace(`Received RETRY ACK — resending window from packet ${this.fileXfer.packetPosition}`);
            void this.sendWindow();
            return;
        }

        this.fileXfer.packetPosition += this.fileXfer.lastWindowSize;

        if (messageHeader.ACKS_VALUE === ACKS.DOUBLE){
            multiplier = 2;
            this.log.trace(`Received a DOUBLE ACK! Changed window size to ${this.fileXfer.windowSize * multiplier}`);
        } else if (messageHeader.ACKS_VALUE === ACKS.STAY){
            this.log.trace(`Received a STAY ACK! Doing nothing...`);
        } else if (messageHeader.ACKS_VALUE === ACKS.HALF){
            if (this.fileXfer.windowSize % 2 === 0){
                multiplier = 0.5;
                this.log.trace(`Received a HALF ACK! Changed window size to ${this.fileXfer.windowSize * multiplier}`);
            } else {
                this.log.trace(`Received a HALF ACK, but window size is odd. Keeping as is.`);
            }
        }
        
        this.fileXfer.windowSize *= multiplier;
        
        if (this.fileXfer.packetPosition + this.fileXfer.windowSize > this.fileData.totalPackets){
            this.fileXfer.windowSize = (this.fileData.totalPackets - this.fileXfer.packetPosition) + 1;
            this.log.debug(`For last window, changed size to ${this.fileXfer.windowSize}`);
        }
        
        void this.sendWindow();
    }
    
    handleFileDownload(){
        
        if (this.request === null){
            this.log.error(`handleFileDownload() called when this.request was null`);
            return;
        }
        
        //message: Buffer, messageHeader: UDPHeader, remoteInfo: dgram.RemoteInfo
        const message = this.request
        const messageHeader = this.request.header;
        
        const filename = message.payload.slice(0, messageHeader.dataLength);
        const filepath = path.join(this.folderRoot, filename.toString());
        
        if (!fs.existsSync(filepath)){
            this.log.error(`File does not exist!`);
            const header = new UDPHeader(messageHeader.messageNumber + 1, 0x01, 0x01, MESSAGES.FILE_DOWNLOAD_NOT_FOUND, 0x00, 0x00);
            this.socket.send(header.asBinary(), this.peerPort, this.peerAddress);
            this.cleanupSendTransfer();
            return;
        }
        
        const filesize = fs.statSync(filepath).size;
        const file = fs.readFileSync(filepath);
        const fullPackets = Math.floor(filesize / 1400);
        const leftoverSize = filesize % 1400;
        
        let totalPackets = fullPackets;
        
        if (leftoverSize !== 0){
            totalPackets += 1;
        }
        
        this.fileData = { totalPackets, fullPackets, leftoverSize, file };
        this.fileXfer = {
            windowSize: 5,
            packetPosition: 1,
            messageNumber: messageHeader.messageNumber + 1,
            lastWindowSize: 0,
        };
        
        const remoteInfo: dgram.RemoteInfo = {
            port: this.peerPort,
            address: this.peerAddress,
            family: 'IPv4', // Not needed strictly
            size: -1, // Not needed strictly
        };
        
        this.log.debug(`We have ${fullPackets} full sized packets, and a leftover packet of size ${leftoverSize}`);
        this.log.info(`Starting sending file ${filename} to ${this.peerAddress}:${this.peerPort}`);
        void this.sendWindow();
    }
    
    sendWindow = async () => {
        
        const packetsLeft = this.fileData.totalPackets - this.fileXfer.packetPosition + 1;
        
        if (packetsLeft === 0){
            this.log.trace(`sendWindow: transfer complete for ${this.request?.payload.toString()}`);
            this.cleanupSendTransfer();
            return;
        }
        
        if (packetsLeft < this.fileXfer.windowSize){
            this.fileXfer.windowSize = packetsLeft;
        }
        
        this.fileXfer.lastWindowSize = this.fileXfer.windowSize;

        for (let i = 0; i < this.fileXfer.windowSize; i++){
            const packetNumber = this.fileXfer.packetPosition + i;
            this.log.trace(`Set packet number to ${packetNumber}`);
            
            const fileSeek = (packetNumber - 1) * 1400;
            const payload = this.fileData.file.slice(fileSeek, fileSeek + 1400);
            const responseHeader = new UDPHeader(this.fileXfer.messageNumber, packetNumber, this.fileData.totalPackets, MESSAGES.FILE_DOWNLOAD_CONTENTS, 0x00, payload.length);
            const packet = Buffer.concat([responseHeader.asBinary(), payload]);
            
            this.socket.send(packet, this.peerPort, this.peerAddress);
            if ((i + 1) % SETTINGS.SEND_INTERVAL_COUNT === 0) {
                await sleep(SETTINGS.SEND_INTERVAL_TIME);
            }
        }

        if (this.fileXfer.packetPosition + this.fileXfer.lastWindowSize > this.fileData.totalPackets){
            this.log.info(`Sent last window for ${this.request?.payload.toString()} to ${this.peerAddress}:${this.peerPort}`);
        }
    }
    
    // Acting as client
    
    /**
    * requestFile takes a filename to request, and sends a request to the peer
    * It also initializes a recvWindow and timeout, and returns a promise
    * which will eventually be resolved when the download is complete.
    * 
    * @param filename The file to request from the peer
    * @returns Promise which resolves when the download is complete
    */
    requestFile(filename: string){
        
        const messageHeader = new UDPHeader(null, 0x01, 0x01, MESSAGES.FILE_DOWNLOAD_REQUEST, 0x00, filename.length);
        const payload = Buffer.from(filename);
        const packet = Buffer.concat([messageHeader.asBinary(), payload]);
        
        this.request = {
            header: messageHeader,
            payload: payload,
        };
        
        this.recvWindowExpected = 5; // Initial window size
        this.recvMessages = [];
        this.recvWindow = [];
        this.receivedPackets = new Set();
        this.windowRetryCount = 0;
        this.totalExpected = -1;
        this.finalPort = false;
        this.sentAt = performance.now();
        
        // Send the actual request
        this.socket.send(packet, this.peerPort, this.peerAddress);
        
        // Register the timeout handler (for entire window)
        this.timeout = setTimeout(this.handleTimeout.bind(this), this.recvTimeoutMs());
        
        // Return a promise, store the resolution functions for later use
        return new Promise((resolve, reject) => {
            this.dataResolver = { resolve, reject };
        });
    }
    
    handleFileResponse(packet: Buffer, messageHeader: UDPHeader, remoteInfo: dgram.RemoteInfo){
        
        const message: message = {
            header: messageHeader,
            payload: packet.slice(10),
        };
        
        this.log.trace(`Received packet number ${messageHeader.packetNumber}`);
        
        // Update the server port to the one its using for our request
        if (this.finalPort === false){
            this.peerPort = remoteInfo.port;
            this.finalPort = true;
        }
        
        const packetNumber = messageHeader.packetNumber;
        if (this.receivedPackets.has(packetNumber)){
            return;
        }

        this.recvAt = performance.now();
        this.receivedPackets.add(packetNumber);
        this.recvMessages.push(message);
        
        // Set the total expected for this file, if not yet set
        if (this.totalExpected === -1){
            this.totalExpected = messageHeader.totalPackets;
        }
        
        if (this.receivedPackets.size === this.totalExpected){
            this.log.debug(`Received all ${this.totalExpected} unique packets`);
            this.assembleFile();
            
            if (this.timeout !== null){
                clearTimeout(this.timeout);
            }
            
            return;
        }
        
        if (this.timeout){
            clearTimeout(this.timeout);
        }
        this.timeout = setTimeout(this.handleTimeout.bind(this), this.recvTimeoutMs());

        // Otherwise we wait for window to fill up (or timeout)
        this.recvWindow.push(message);
        
        // Check if window is full
        if (this.recvWindow.length === this.recvWindowExpected){
            this.log.trace(`Window of size ${this.recvWindowExpected} is full!`);
            this.windowRetryCount = 0;
            this.recvWindow = [];
            
            let ackHeader: UDPHeader;
            
            if (this.timedOut === true){
                // We have previously timed out
                this.timeoutSuccessCounter++;
                
                if (this.timeoutSuccessCounter === CONSECUTIVE_FULL_WINDOW_DOUBLE){
                    this.log.info(`${CONSECUTIVE_FULL_WINDOW_DOUBLE} 100% windows. Will allow window to be doubled again`);
                    this.timedOut = false;
                    this.timeoutSuccessCounter = 0;
                }
            }
            
            if (this.timedOut === true){
                // TODO: Change expected length if its less? (Last window or sth. idk)
                // We were previously timed out. So send the ACK to stay at current window size (instead of double)
                ackHeader = new UDPHeader(null, UDPHeader.makeUInt16(ACKS.STAY, 0x00), 0x01, MESSAGES.ACK, 0x00, 0x00);
            } else {
                this.recvWindowExpected *= 2;
                ackHeader = new UDPHeader(null, UDPHeader.makeUInt16(ACKS.DOUBLE, 0x00), 0x01, MESSAGES.ACK, 0x00, 0x00);
            }
            
            // Reset any window timeout
            if (this.timeout){
                clearTimeout(this.timeout);
            }
            
            // const packetsLeft = this.totalExpected - (this.recvMessages.length + this.recvAssumedCount + this.recvWindowExpected);
            // const packetsLeft = this.totalExpected - (this.recvMessages.length - this.recvWindow.length + this.recvAssumedCount + this.recvWindowExpected);
            
            
            // if (packetsLeft < this.recvWindowExpected){
            //     this.log.debug(`packetsLeft (${packetsLeft}) is less than recvExpected (${this.recvWindowExpected}). Changing it...`);
            //     this.recvWindowExpected = packetsLeft;
            // }
            
            // Request next window
            this.timeout = setTimeout(this.handleTimeout.bind(this), this.recvTimeoutMs());
            this.socket.send(ackHeader.asBinary(), this.peerPort, this.peerAddress);
        }        
    }

    rejectDownload(reason: string){
        this.log.error(reason);
        if (this.timeout !== null){
            clearTimeout(this.timeout);
            this.timeout = null;
        }
        this.dataResolver.reject(new Error(reason));
    }
    
    handleTimeout(){
        
        this.timedOut = true;
        this.timeoutSuccessCounter = 0;
        this.recvAt = performance.now();
        
        // Currently only handle timeouts when we request a file download

        // Actually, also for manifest request

        if (this.request?.header.messageType === MESSAGES.MANIFEST_REQUEST){
            this.attemptCount += 1;

            if (this.attemptCount <= MANIFEST_RETRY_LIMIT){
                this.log.warn(`Timed out on manifest request. Retrying... (Attempt ${this.attemptCount})`)
                
                if (this.timeout !== null){
                    clearTimeout(this.timeout);
                }

                this.requestManifest();
            } else {
                this.log.error(`Failed to get manifest from ${this.peerAddress}:${this.peerPort}`);
                this.dataResolver.reject();
            }

            return;
        }

        if (this.request?.header.messageType === MESSAGES.FILE_DOWNLOAD_REQUEST){

            if (this.receivedPackets.size === this.totalExpected){
                this.assembleFile();
                return;
            }

            if (this.recvWindow.length === 0){
                if (this.receivedPackets.size === 0){
                    this.rejectDownload(`No response from peer for ${this.request.payload.toString()}`);
                } else {
                    this.rejectDownload(`Timed out waiting for next window (${this.receivedPackets.size}/${this.totalExpected} packets so far)`);
                }
                return;
            }

            const recvRatio = this.recvWindow.length / this.recvWindowExpected;
            this.log.debug(`Timed out with ${this.recvWindow.length}/${this.recvWindowExpected} packets in window (${(recvRatio * 100).toFixed(0)}%)`);

            if (this.recvWindow.length < this.recvWindowExpected){
                if (this.windowRetryCount < WINDOW_RETRY_LIMIT){
                    this.windowRetryCount++;
                    this.log.warn(
                        `Incomplete window (${this.recvWindow.length}/${this.recvWindowExpected}), RETRY ${this.windowRetryCount}/${WINDOW_RETRY_LIMIT}`
                    );
                    this.recvWindow = [];
                    const ackHeader = new UDPHeader(null, UDPHeader.makeUInt16(ACKS.RETRY, 0x00), 0x01, MESSAGES.ACK, 0x00, 0x00);
                    if (this.timeout){
                        clearTimeout(this.timeout);
                    }
                    this.timeout = setTimeout(this.handleTimeout.bind(this), this.recvTimeoutMs());
                    this.socket.send(ackHeader.asBinary(), this.peerPort, this.peerAddress);
                    return;
                }
                this.rejectDownload(
                    `Incomplete window for ${this.request.payload.toString()} (${this.receivedPackets.size}/${this.totalExpected} unique packets after ${WINDOW_RETRY_LIMIT} retries)`
                );
                return;
            }

            // Full unique window but still waiting — ACK race; request next window.
            this.recvWindow = [];
            const ackHeader = new UDPHeader(null, UDPHeader.makeUInt16(ACKS.STAY, 0x00), 0x01, MESSAGES.ACK, 0x00, 0x00);
            if (this.timeout){
                clearTimeout(this.timeout);
            }
            this.timeout = setTimeout(this.handleTimeout.bind(this), this.recvTimeoutMs());
            this.socket.send(ackHeader.asBinary(), this.peerPort, this.peerAddress);
        } else {
            this.log.error(`Wrong message type??? WTF`);
        }
    }
    
    assembleFile(){

        if (this.receivedPackets.size !== this.totalExpected){
            this.rejectDownload(
                `Refusing to write ${this.request?.payload.toString()}: ${this.receivedPackets.size}/${this.totalExpected} unique packets`
            );
            return;
        }

        const buffer = Buffer.alloc(this.totalExpected * 1400);
        const timeTaken = this.recvAt - this.sentAt;
        
        for (let i = 0; i < this.recvMessages.length; i++){
            const packetIndex = this.recvMessages[i].header.packetNumber - 1;
            const filePosition = packetIndex * 1400;
            this.recvMessages[i].payload.copy(buffer, filePosition, 0, this.recvMessages[i].payload.length);
        }

        const lastPacket = this.recvMessages.find(m => m.header.packetNumber === this.totalExpected);
        let finalFileSize = buffer.length;
        if (lastPacket && lastPacket.payload.length < 1400){
            finalFileSize = (this.totalExpected - 1) * 1400 + lastPacket.payload.length;
        }
        const finalFile = buffer.slice(0, finalFileSize);
        const throughput = finalFileSize / timeTaken;
        this.log.info(
            `Received ${this.receivedPackets.size}/${this.totalExpected} unique packets for ${this.request?.payload.toString()} in ${timeTaken.toFixed(2)}ms (${throughput.toFixed(2)}KB/s)`
        );
        
        const filename = this.request?.payload.toString() || 'backup.bin';
        const outPath = path.join(this.folderRoot, filename);
        const tmpPath = `${outPath}.tmp`;
        fs.writeFileSync(tmpPath, finalFile);
        fs.renameSync(tmpPath, outPath);
        
        // Reset params
        this.request = null;
        this.recvMessages = [];
        this.receivedPackets = new Set();
        this.recvWindowExpected = -1;
        this.recvWindow = [];
        this.timedOut = false;
        this.timeoutSuccessCounter = 0;
        this.recvWindowExpected = 0;
        
        if (this.timeout !== null){
            clearTimeout(this.timeout);
        }
        
        this.dataResolver.resolve();
    }
    
    async requestManifest(): Promise<Buffer> {

        const header = new UDPHeader(null, 0x01, 0x01, MESSAGES.MANIFEST_REQUEST, 0x00, 0x00);

        this.request = {
            header: header,
            payload: Buffer.alloc(0),
        };

        // If first time, we are starting fresh
        // Else timeout will increment it.
        if (this.attemptCount === 0){
            this.attemptCount = 1;
        }

        this.socket.send(header.asBinary(), this.peerPort, this.peerAddress);
        this.timeout = setTimeout(this.handleTimeout.bind(this), SETTINGS.PEER_RECV_TIMEOUT);

        return new Promise((resolve, reject) => {
            this.dataResolver = { resolve, reject };
        });
    }

    handleManifestResponse(manifest: Buffer){
        this.log.trace(`Received manifest from ${this.peerAddress}:${this.peerPort}`);

        if (this.timeout !== null){
            clearTimeout(this.timeout);
        }

        this.dataResolver.resolve(manifest);
    }
}