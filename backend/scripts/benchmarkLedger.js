const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env.test") });

const mongoose = require("mongoose");
const userModel = require("../src/models/user.models");
const accountModel = require("../src/models/account.model");
const transactionModel = require("../src/models/transaction.model");
const ledgerModel = require("../src/models/ledger.model");

const NUM_ACCOUNTS = 40;
const INITIAL_BALANCE_PER_ACCOUNT = 100000;
const NUM_TRANSFERS = 10000;
const BATCH_SIZE = 2000;
const BENCHMARK_RUNS = 20;

const TEST_MONGO_URI =
    process.env.MONGO_URI ||
    process.env.MONGODB_URI ||
    "mongodb://127.0.0.1:27018/vaultbank_test?directConnection=true";

// Safety guard: galti se production / Atlas database wipe na ho jaaye
function assertLocalTestDb(uri) {
    const isLocal = uri.includes("127.0.0.1") || uri.includes("localhost");
    const isTestDb = uri.includes("vaultbank_test");
    if (!isLocal || !isTestDb) {
        throw new Error(
            `Blocked! Refusing to run benchmark on non-test URI: ${uri}`
        );
    }
}

// MongoDB explain() ke nested winningPlan se saare stage names nikaalne ke liye (e.g. "SORT -> COLLSCAN")
function extractPlanStages(plan, stages = []) {
    if (!plan) return stages;
    if (plan.stage) stages.push(plan.stage);
    if (plan.inputStage) extractPlanStages(plan.inputStage, stages);
    if (Array.isArray(plan.inputStages)) {
        for (const sub of plan.inputStages) {
            extractPlanStages(sub, stages);
        }
    }
    return stages;
}

async function insertInBatches(model, docs) {
    for (let i = 0; i < docs.length; i += BATCH_SIZE) {
        const chunk = docs.slice(i, i + BATCH_SIZE);
        await model.insertMany(chunk, { ordered: false });
    }
}

async function seedDatabase() {
    console.log("\n=== 1. Seeding 40 Accounts & 10,000 Transfers ===");
    const seedStart = Date.now();

    // Purana test data saaf karo
    await Promise.all([
        userModel.deleteMany({}),
        accountModel.deleteMany({}),
        transactionModel.deleteMany({}),
        ledgerModel.collection.deleteMany({}),
    ]);

    // 1. Dummy users direct collection mein insert karo (bcrypt overhead aur extra hooks avoid karne ke liye)
    const systemUserId = new mongoose.Types.ObjectId();
    const userDocs = [
        {
            _id: systemUserId,
            firstname: "System",
            lastname: "Vault",
            email: "system.bench@vaultbank.test",
            password: "hashed_dummy_password",
        },
    ];

    const accountUserIds = [];
    for (let i = 0; i < NUM_ACCOUNTS; i++) {
        const uid = new mongoose.Types.ObjectId();
        accountUserIds.push(uid);
        userDocs.push({
            _id: uid,
            firstname: `User${i}`,
            lastname: "Bench",
            email: `user${i}.bench@vaultbank.test`,
            password: "hashed_dummy_password",
        });
    }
    await userModel.collection.insertMany(userDocs);

    // 2. System account + 40 user accounts banao
    // 2. System account + 40 user accounts banao
    const systemAccountId = new mongoose.Types.ObjectId();
    const accountDocs = [
        {
            _id: systemAccountId,
            user: systemUserId,
            accountNumber: "9990000000000",
            DateOfBirth: new Date("1990-01-01"),
            mobileNumber: "9999999999",
            status: "ACTIVE",
        },
    ];

    const userAccounts = [];
    const expectedBalance = new Map();
    expectedBalance.set(systemAccountId.toString(), 0);

    for (let i = 0; i < NUM_ACCOUNTS; i++) {
        const accId = new mongoose.Types.ObjectId();
        accountDocs.push({
            _id: accId,
            user: accountUserIds[i],
            accountNumber: `100000000${String(i).padStart(4, "0")}`,
            DateOfBirth: new Date("1995-01-01"),
            mobileNumber: `900000${String(i).padStart(4, "0")}`,
            status: "ACTIVE",
        });
        userAccounts.push(accId);
        expectedBalance.set(accId.toString(), 0);
    }
    await accountModel.insertMany(accountDocs);
    // 3. Transactions aur unki double-entry Ledger rows memory mein taiyaar karo
    const txDocs = [];
    const ledgerDocs = [];
    const now = Date.now();
    const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

    // 3a. Initial funding: System account se har user ko ₹1,00,000
    for (let i = 0; i < NUM_ACCOUNTS; i++) {
        const txId = new mongoose.Types.ObjectId();
        const receiverId = userAccounts[i];
        const createdAt = new Date(now - NINETY_DAYS_MS - (NUM_ACCOUNTS - i) * 1000);

        txDocs.push({
            _id: txId,
            fromAccount: systemAccountId,
            toAccount: receiverId,
            amount: INITIAL_BALANCE_PER_ACCOUNT,
            idempotencyKey: `BENCH-INIT-${i}`,
            status: "COMPLETED",
            description: "Initial benchmark funding",
            createdAt,
            updatedAt: createdAt,
        });

        ledgerDocs.push(
            {
                account: systemAccountId,
                amount: INITIAL_BALANCE_PER_ACCOUNT,
                transaction: txId,
                type: "DEBIT",
                createdAt,
                updatedAt: createdAt,
            },
            {
                account: receiverId,
                amount: INITIAL_BALANCE_PER_ACCOUNT,
                transaction: txId,
                type: "CREDIT",
                createdAt,
                updatedAt: createdAt,
            }
        );

        expectedBalance.set(
            systemAccountId.toString(),
            expectedBalance.get(systemAccountId.toString()) - INITIAL_BALANCE_PER_ACCOUNT
        );
        expectedBalance.set(
            receiverId.toString(),
            expectedBalance.get(receiverId.toString()) + INITIAL_BALANCE_PER_ACCOUNT
        );
    }

    // 3b. 10,000 valid random transfers generate karo (timestamps 90 days mein distributed)
    for (let i = 0; i < NUM_TRANSFERS; i++) {
        let senderIdx = Math.floor(Math.random() * NUM_ACCOUNTS);
        let receiverIdx = Math.floor(Math.random() * NUM_ACCOUNTS);
        if (receiverIdx === senderIdx) {
            receiverIdx = (senderIdx + 1) % NUM_ACCOUNTS;
        }

        const senderId = userAccounts[senderIdx];
        const receiverId = userAccounts[receiverIdx];
        const senderBal = expectedBalance.get(senderId.toString());

        // Ensure koi account kabhi negative na jaaye
        const amount = Math.min(Math.floor(Math.random() * 490) + 10, senderBal);
        if (amount <= 0) continue;

        const txId = new mongoose.Types.ObjectId();
        const createdAt = new Date(
            now - Math.floor(Math.random() * NINETY_DAYS_MS)
        );

        txDocs.push({
            _id: txId,
            fromAccount: senderId,
            toAccount: receiverId,
            amount,
            idempotencyKey: `BENCH-TX-${i}`,
            status: "COMPLETED",
            description: `Benchmark transfer #${i}`,
            createdAt,
            updatedAt: createdAt,
        });

        ledgerDocs.push(
            {
                account: senderId,
                amount,
                transaction: txId,
                type: "DEBIT",
                createdAt,
                updatedAt: createdAt,
            },
            {
                account: receiverId,
                amount,
                transaction: txId,
                type: "CREDIT",
                createdAt,
                updatedAt: createdAt,
            }
        );

        expectedBalance.set(senderId.toString(), senderBal - amount);
        expectedBalance.set(
            receiverId.toString(),
            expectedBalance.get(receiverId.toString()) + amount
        );
    }

    await insertInBatches(transactionModel, txDocs);
    await insertInBatches(ledgerModel, ledgerDocs);

    const elapsedSec = ((Date.now() - seedStart) / 1000).toFixed(2);
    console.log(
        `Seeded ${txDocs.length} transactions & ${ledgerDocs.length} ledger rows in ${elapsedSec}s`
    );

    return { systemAccountId, userAccounts, expectedBalance };
}

async function verifyLedgerIntegrity(systemAccountId, userAccounts, expectedBalance) {
    console.log("\n=== 2. Running Ledger Integrity Verification ===");

    // Check A: Poori ledger collection mein Total DEBIT === Total CREDIT
    const [totals] = await ledgerModel.aggregate([
        {
            $group: {
                _id: null,
                totalRows: { $sum: 1 },
                totalDebits: {
                    $sum: { $cond: [{ $eq: ["$type", "DEBIT"] }, "$amount", 0] },
                },
                totalCredits: {
                    $sum: { $cond: [{ $eq: ["$type", "CREDIT"] }, "$amount", 0] },
                },
            },
        },
    ]);

    const zeroSumPassed = totals.totalDebits === totals.totalCredits;

    // Check B: Har ek account ka getBalance() expected balance se match karo
    const allAccountDocs = await accountModel.find({});
    let mismatches = 0;
    let negativeUserAccounts = 0;
    let sumUserBalances = 0;

    for (const acc of allAccountDocs) {
        const actualBal = await acc.getBalance();
        const expBal = expectedBalance.get(acc._id.toString());

        if (actualBal !== expBal) mismatches++;

        if (acc._id.toString() !== systemAccountId.toString()) {
            sumUserBalances += actualBal;
            if (actualBal < 0) negativeUserAccounts++;
        }
    }

    const expectedTotalMoney = NUM_ACCOUNTS * INITIAL_BALANCE_PER_ACCOUNT;
    const conservationPassed = sumUserBalances === expectedTotalMoney;

    console.table([
        { Check: "Total Ledger Rows", Value: totals.totalRows, Status: "OK" },
        {
            Check: "Global Zero-Sum (Debits === Credits)",
            Value: `${totals.totalDebits} === ${totals.totalCredits}`,
            Status: zeroSumPassed ? "PASS" : "FAIL",
        },
        {
            Check: "Money Conservation (Sum of 40 User Accounts)",
            Value: `${sumUserBalances} === ${expectedTotalMoney}`,
            Status: conservationPassed ? "PASS" : "FAIL",
        },
        {
            Check: "Per-Account Balance Mismatches",
            Value: mismatches,
            Status: mismatches === 0 ? "PASS" : "FAIL",
        },
        {
            Check: "Negative User Accounts",
            Value: negativeUserAccounts,
            Status: negativeUserAccounts === 0 ? "PASS" : "FAIL",
        },
    ]);

    if (!zeroSumPassed || !conservationPassed || mismatches > 0 || negativeUserAccounts > 0) {
        throw new Error("Ledger integrity check FAILED!");
    }
}

async function measureQueryPerformance(label, targetAccountId) {
    // 1. MongoDB executionStats for getTransactionHistory query
    const explainHistory = await ledgerModel
        .find({ account: targetAccountId })
        .sort({ createdAt: -1 })
        .explain("executionStats");

    const historyStats = explainHistory.executionStats;
    const historyPlan = extractPlanStages(
        explainHistory.queryPlanner.winningPlan
    ).join(" -> ");

    // 2. Average wall-clock latency across 20 runs of getTransactionHistory (find + sort)
    const histStart = process.hrtime.bigint();
    for (let i = 0; i < BENCHMARK_RUNS; i++) {
        await ledgerModel
            .find({ account: targetAccountId })
            .sort({ createdAt: -1 })
            .lean();
    }
    const avgHistoryMs = Number(
        (Number(process.hrtime.bigint() - histStart) / 1e6 / BENCHMARK_RUNS).toFixed(2)
    );

    // 3. Average wall-clock latency across 20 runs of account.getBalance()
    const targetAccDoc = await accountModel.findById(targetAccountId);
    const balStart = process.hrtime.bigint();
    for (let i = 0; i < BENCHMARK_RUNS; i++) {
        await targetAccDoc.getBalance();
    }
    const avgBalanceMs = Number(
        (Number(process.hrtime.bigint() - balStart) / 1e6 / BENCHMARK_RUNS).toFixed(2)
    );

    return {
        Scenario: label,
        Plan: historyPlan,
        DocsExamined: historyStats.totalDocsExamined,
        KeysExamined: historyStats.totalKeysExamined,
        Returned: historyStats.nReturned,
        "ExplainMs": historyStats.executionTimeMillis,
        "AvgHistoryMs (20 runs)": avgHistoryMs,
        "AvgGetBalanceMs (20 runs)": avgBalanceMs,
    };
}

async function runIndexBenchmark(targetAccountId) {
    console.log("\n=== 3. Benchmarking COLLSCAN vs IXSCAN ===");

    // Step A: Sirf default _id index chhod kar baaki custom indexes drop karo (true COLLSCAN test)
    await ledgerModel.collection.dropIndexes();
    const beforeStats = await measureQueryPerformance(
        "BEFORE (No Index)",
        targetAccountId
    );

    // Step B: Compound index { account: 1, createdAt: -1 } create karo
    await ledgerModel.collection.createIndex({ account: 1, createdAt: -1 });
    const afterStats = await measureQueryPerformance(
        "AFTER ({ account: 1, createdAt: -1 })",
        targetAccountId
    );

    console.table([beforeStats, afterStats]);

    const docsReduction = (
        ((beforeStats.DocsExamined - afterStats.DocsExamined) /
            beforeStats.DocsExamined) *
        100
    ).toFixed(1);

    console.log(
        `\nDocs Examined dropped from ${beforeStats.DocsExamined} -> ${afterStats.DocsExamined} (${docsReduction}% reduction)`
    );
}

async function main() {
    assertLocalTestDb(TEST_MONGO_URI);
    await mongoose.connect(TEST_MONGO_URI);
    console.log(`Connected to local test DB: ${TEST_MONGO_URI}`);

    const { systemAccountId, userAccounts, expectedBalance } = await seedDatabase();
    await verifyLedgerIntegrity(systemAccountId, userAccounts, expectedBalance);
    await runIndexBenchmark(userAccounts[0]);
}

main()
    .catch((err) => {
        console.error("Benchmark failed:", err);
        process.exitCode = 1;
    })
    .finally(async () => {
        await mongoose.disconnect();
    });