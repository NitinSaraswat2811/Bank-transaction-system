// Load .env.test BEFORE importing the app so tests connect only to local Docker MongoDB
require("dotenv").config({ path: ".env.test", override: true });

const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const request = require("supertest");

const app = require("../src/app");
const userModel = require("../src/models/user.models");
const accountModel = require("../src/models/account.model");
const transactionModel = require("../src/models/transaction.model");
const ledgerModel = require("../src/models/ledger.model");
const tokenBlacklistModel = require("../src/models/blackList.model");

// Allow enough time for 100 concurrent HTTP requests + MongoDB transactions
jest.setTimeout(30000);

describe("VaultBank Transfer Concurrency, Idempotency & Edge-Case Tests", () => {
    let senderUser;
    let receiverUser;
    let systemUser;

    let senderAccount;
    let receiverAccount;
    let systemAccount;

    let senderAuthToken;

    const INITIAL_SENDER_BALANCE = 1000;
    const TRANSFER_AMOUNT = 100;
    const CONCURRENT_REQUEST_COUNT = 100;

    beforeAll(async () => {
        const testDatabaseUri = process.env.MONGO_URI_TEST;

        if (!testDatabaseUri) {
            throw new Error("MONGO_URI_TEST is missing in .env.test");
        }

        // Safety guard: refuse to run deleteMany() against Atlas or any non-local DB
        if (!/localhost|127\.0\.0\.1/.test(testDatabaseUri)) {
            throw new Error(
                "Refusing to run tests against a non-local database URI"
            );
        }

        await mongoose.connect(testDatabaseUri);

        // Pre-create collections and unique indexes before concurrent transactions start
        await Promise.all([
            userModel.createCollection(),
            accountModel.createCollection(),
            transactionModel.createCollection(),
            ledgerModel.createCollection(),
            tokenBlacklistModel.createCollection(),
        ]);

        await Promise.all([
            userModel.syncIndexes(),
            accountModel.syncIndexes(),
            transactionModel.syncIndexes(),
            ledgerModel.syncIndexes(),
        ]);
    });

    beforeEach(async () => {
        // Wipe test collections clean before every test so runs are repeatable
        await Promise.all([
            ledgerModel.collection.deleteMany({}),
            transactionModel.deleteMany({}),
            accountModel.deleteMany({}),
            userModel.deleteMany({}),
            tokenBlacklistModel.deleteMany({}),
        ]);

        // 1. Seed system, sender, and receiver users
        systemUser = await userModel.create({
            email: "system@vaultbank.com",
            password: "SystemPassword123",
            firstname: "Vault",
            lastname: "System",
            systemUser: true,
        });

        senderUser = await userModel.create({
            email: "sender@vaultbank.com",
            password: "SenderPassword123",
            firstname: "Sender",
            lastname: "User",
        });

        receiverUser = await userModel.create({
            email: "receiver@vaultbank.com",
            password: "ReceiverPassword123",
            firstname: "Receiver",
            lastname: "User",
        });

        // 2. Seed ACTIVE accounts for all three users
        systemAccount = await accountModel.create({
            user: systemUser._id,
            accountNumber: "1000000000001",
            mobileNumber: "9876543210",
            DateOfBirth: new Date("1990-01-01"),
            status: "ACTIVE",
            currency: "INR",
        });

        senderAccount = await accountModel.create({
            user: senderUser._id,
            accountNumber: "1001112223334",
            mobileNumber: "9876543211",
            DateOfBirth: new Date("2000-01-01"),
            status: "ACTIVE",
            currency: "INR",
        });

        receiverAccount = await accountModel.create({
            user: receiverUser._id,
            accountNumber: "1005556667778",
            mobileNumber: "9876543212",
            DateOfBirth: new Date("2000-02-02"),
            status: "ACTIVE",
            currency: "INR",
        });

        // 3. Fund senderAccount with 1000 via balanced system DEBIT + sender CREDIT
        const initialFundingTransaction = await transactionModel.create({
            fromAccount: systemAccount._id,
            toAccount: senderAccount._id,
            amount: INITIAL_SENDER_BALANCE,
            idempotencyKey: "SEED-INITIAL-FUNDS-1000",
            status: "COMPLETED",
            description: "Initial test funding",
        });

        await ledgerModel.insertMany([
            {
                account: systemAccount._id,
                amount: INITIAL_SENDER_BALANCE,
                transaction: initialFundingTransaction._id,
                type: "DEBIT",
            },
            {
                account: senderAccount._id,
                amount: INITIAL_SENDER_BALANCE,
                transaction: initialFundingTransaction._id,
                type: "CREDIT",
            },
        ]);

        // 4. Sign a valid JWT matching authMiddleware (expects decoded.userId)
        senderAuthToken = jwt.sign(
            { userId: senderUser._id.toString() },
            process.env.JWT_SECRET,
            { expiresIn: "1h" }
        );
    });

    afterAll(async () => {
        await mongoose.connection.close();
    });

    test("100 simultaneous transfers (unique keys) never overdraft and keep whole ledger balanced", async () => {
        const transferRequests = Array.from(
            { length: CONCURRENT_REQUEST_COUNT },
            (_, index) => {
                return request(app)
                    .post("/api/transactions")
                    .set("Authorization", `Bearer ${senderAuthToken}`)
                    .send({
                        fromAccountNumber: senderAccount.accountNumber,
                        toAccountNumber: receiverAccount.accountNumber,
                        toAccountHolderName: "ReceiverUser",
                        amount: TRANSFER_AMOUNT,
                        description: `Concurrent transfer #${index + 1}`,
                        idempotencyKey: `CONCURRENT-UNIQUE-KEY-${index + 1}`,
                    });
            }
        );

        const responses = await Promise.all(transferRequests);

        const successfulResponses = responses.filter((res) => res.status === 201);
        const serverErrorResponses = responses.filter((res) => res.status >= 500);

        const finalSenderBalance = await senderAccount.getBalance();
        const finalReceiverBalance = await receiverAccount.getBalance();

        // Check double-entry ledger invariant across the entire collection
        const allLedgerEntries = await ledgerModel.find({});
        const sumLedgerByType = (entryType) =>
            allLedgerEntries
                .filter((entry) => entry.type === entryType)
                .reduce((runningTotal, entry) => runningTotal + entry.amount, 0);

        const totalDebits = sumLedgerByType("DEBIT");
        const totalCredits = sumLedgerByType("CREDIT");

        console.log("=== Concurrency Overdraft Test Results ===");
        console.log(`Succeeded (201): ${successfulResponses.length}`);
        console.log(`Server Errors (5xx): ${serverErrorResponses.length}`);
        console.log(`Final Sender Balance: ${finalSenderBalance}`);
        console.log(`Final Receiver Balance: ${finalReceiverBalance}`);
        console.log(`Total Ledger Debits: ${totalDebits} | Credits: ${totalCredits}`);

        expect(serverErrorResponses.length).toBe(0);
        expect(totalDebits).toBe(totalCredits);
        expect(finalSenderBalance).toBeGreaterThanOrEqual(0);
        expect(finalSenderBalance + finalReceiverBalance).toBe(INITIAL_SENDER_BALANCE);
        expect(successfulResponses.length).toBe(10);
        expect(finalSenderBalance).toBe(0);
        expect(finalReceiverBalance).toBe(INITIAL_SENDER_BALANCE);
    });

    test("100 simultaneous transfers with the SAME idempotency key process exactly once with no 5xx errors", async () => {
        const sharedIdempotencyKey = "SHARED-IDEMPOTENCY-KEY-001";

        const duplicateTransferRequests = Array.from(
            { length: CONCURRENT_REQUEST_COUNT },
            () => {
                return request(app)
                    .post("/api/transactions")
                    .set("Authorization", `Bearer ${senderAuthToken}`)
                    .send({
                        fromAccountNumber: senderAccount.accountNumber,
                        toAccountNumber: receiverAccount.accountNumber,
                        toAccountHolderName: "ReceiverUser",
                        amount: TRANSFER_AMOUNT,
                        description: "Idempotency replay test",
                        idempotencyKey: sharedIdempotencyKey,
                    });
            }
        );

        const responses = await Promise.all(duplicateTransferRequests);

        const serverErrorResponses = responses.filter((res) => res.status >= 500);
        const matchingTransactions = await transactionModel.find({
            idempotencyKey: sharedIdempotencyKey,
        });

        console.log("=== Idempotency Replay Test Results ===");
        console.log(`Transactions created: ${matchingTransactions.length}`);
        console.log(`Server Errors (5xx): ${serverErrorResponses.length}`);

        // Assert transaction exists BEFORE accessing matchingTransactions[0]._id
        expect(serverErrorResponses.length).toBe(0);
        expect(matchingTransactions.length).toBe(1);

        const matchingLedgerEntries = await ledgerModel.find({
            transaction: matchingTransactions[0]._id,
        });

        const finalSenderBalance = await senderAccount.getBalance();
        const finalReceiverBalance = await receiverAccount.getBalance();

        expect(matchingLedgerEntries.length).toBe(2); // 1 DEBIT + 1 CREDIT
        expect(finalSenderBalance).toBe(INITIAL_SENDER_BALANCE - TRANSFER_AMOUNT); // 900
        expect(finalReceiverBalance).toBe(TRANSFER_AMOUNT); // 100
    });

    test("Rejects a transfer larger than the sender's current balance", async () => {
        const response = await request(app)
            .post("/api/transactions")
            .set("Authorization", `Bearer ${senderAuthToken}`)
            .send({
                fromAccountNumber: senderAccount.accountNumber,
                toAccountNumber: receiverAccount.accountNumber,
                toAccountHolderName: "ReceiverUser",
                amount: INITIAL_SENDER_BALANCE + 500,
                description: "Overdraft attempt",
                idempotencyKey: "OVER-BALANCE-KEY-001",
            });

        expect(response.status).toBe(400);
        expect(await senderAccount.getBalance()).toBe(INITIAL_SENDER_BALANCE);
        expect(await receiverAccount.getBalance()).toBe(0);
    });

    test("Rejects transfers when sender or receiver account is FROZEN or CLOSED", async () => {
        // Test FROZEN sender account
        await accountModel.findByIdAndUpdate(senderAccount._id, { status: "FROZEN" });

        const frozenSenderResponse = await request(app)
            .post("/api/transactions")
            .set("Authorization", `Bearer ${senderAuthToken}`)
            .send({
                fromAccountNumber: senderAccount.accountNumber,
                toAccountNumber: receiverAccount.accountNumber,
                toAccountHolderName: "ReceiverUser",
                amount: TRANSFER_AMOUNT,
                description: "Transfer from frozen account",
                idempotencyKey: "FROZEN-ACCOUNT-KEY-001",
            });

        expect(frozenSenderResponse.status).toBe(400);

        // Restore sender to ACTIVE, set receiver to CLOSED
        await accountModel.findByIdAndUpdate(senderAccount._id, { status: "ACTIVE" });
        await accountModel.findByIdAndUpdate(receiverAccount._id, { status: "CLOSED" });

        const closedReceiverResponse = await request(app)
            .post("/api/transactions")
            .set("Authorization", `Bearer ${senderAuthToken}`)
            .send({
                fromAccountNumber: senderAccount.accountNumber,
                toAccountNumber: receiverAccount.accountNumber,
                toAccountHolderName: "ReceiverUser",
                amount: TRANSFER_AMOUNT,
                description: "Transfer to closed account",
                idempotencyKey: "CLOSED-ACCOUNT-KEY-001",
            });

        expect(closedReceiverResponse.status).toBe(400);
        expect(await senderAccount.getBalance()).toBe(INITIAL_SENDER_BALANCE);
        expect(await receiverAccount.getBalance()).toBe(0);
    });

    test("Rejects reusing the same idempotency key with a different transfer amount", async () => {
        const reusedKey = "MISMATCH-PAYLOAD-KEY-001";

        // First transfer of 100 succeeds
        const firstResponse = await request(app)
            .post("/api/transactions")
            .set("Authorization", `Bearer ${senderAuthToken}`)
            .send({
                fromAccountNumber: senderAccount.accountNumber,
                toAccountNumber: receiverAccount.accountNumber,
                toAccountHolderName: "ReceiverUser",
                amount: 100,
                description: "Original transfer",
                idempotencyKey: reusedKey,
            });

        expect(firstResponse.status).toBe(201);

        // Reusing the same key with amount 500 must be rejected (400 or 409), not replayed as 200
        const mismatchedResponse = await request(app)
            .post("/api/transactions")
            .set("Authorization", `Bearer ${senderAuthToken}`)
            .send({
                fromAccountNumber: senderAccount.accountNumber,
                toAccountNumber: receiverAccount.accountNumber,
                toAccountHolderName: "ReceiverUser",
                amount: 500,
                description: "Tampered retry with same key",
                idempotencyKey: reusedKey,
            });

        expect([400, 409]).toContain(mismatchedResponse.status);
        expect(await senderAccount.getBalance()).toBe(INITIAL_SENDER_BALANCE - 100);
        expect(await receiverAccount.getBalance()).toBe(100);
    });
});