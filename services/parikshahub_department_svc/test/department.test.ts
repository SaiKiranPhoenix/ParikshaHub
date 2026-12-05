import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { DepartmentSimulator } from '@parikshahub/parikshahub_sim_department_svc/simulator';
import { DepartmentService } from '../src/service.js';

describe('parikshahub_department_svc (DEP-01..10, SC-14 catch-up & Ed25519)', () => {
  it('delivers Ed25519 signed ordered diffs, stalls without gap when endpoint is down, and recovers in order', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const deptId = '01950000-0000-7000-8000-00000000d001';
    const appId = '01950000-0000-7000-8000-00000000a001';

    const holder: { sim?: DepartmentSimulator } = {};
    const svc = new DepartmentService({
      clock,
      webhookSender: async (p) => {
        if (!holder.sim) throw new Error('Simulator not initialized');
        await holder.sim.receiveWebhook({
          departmentId: p.departmentId,
          keyId: p.headers['x-parikshahub-key-id'] ?? '',
          timestampIso: p.headers['x-parikshahub-timestamp'] ?? '',
          deliveryId: p.headers['x-parikshahub-delivery-id'] ?? '',
          seq: Number.parseInt(p.headers['x-parikshahub-seq'] ?? '0', 10),
          signature: p.headers['x-parikshahub-signature'] ?? '',
          rawBody: p.rawBody
        });
      }
    });
    const sim = new DepartmentSimulator({ clock, jwksProvider: () => svc.getJwks() });
    holder.sim = sim;
    svc.registerDepartment(deptId, `http://sim-dept/webhooks/${deptId}`);

    svc.appendFeedEvent({
      departmentId: deptId,
      revision: 1,
      type: 'SELECTION_PUBLISHED',
      changes: [{ applicantId: appId, rollNo: 'SSRB26000017', postCode: 'POST-01', changeType: 'ADDED', rank: 1 }]
    });

    // Endpoint down for a virtual day -> fails safely
    sim.updateSwitches(deptId, { down: true });
    const downRes = await svc.dispatchPendingForDepartment(deptId, 'c-down');
    expect(downRes.failed).toBe(true);
    expect(sim.getDeliveries(deptId)).toHaveLength(0);

    // Revision 2 occurs while department is still down
    clock.advanceBy(86_400_000);
    svc.appendFeedEvent({
      departmentId: deptId,
      revision: 2,
      type: 'REVISION_PUBLISHED',
      changes: [{ applicantId: appId, rollNo: 'SSRB26000017', postCode: 'POST-02', changeType: 'CHANGED', rank: 2 }]
    });

    // Endpoint comes back up -> catches up seq 1 then seq 2 in exact order, zero gaps, valid Ed25519
    sim.updateSwitches(deptId, { down: false });
    const upRes = await svc.dispatchPendingForDepartment(deptId, 'c-up');
    expect(upRes).toEqual({ dispatched: 2, failed: false });
    const delivered = sim.getDeliveries(deptId);
    expect(delivered.map((d) => d.seq)).toEqual([1, 2]);
    expect(delivered.every((d) => d.signatureValid && !d.seqGapDetected)).toBe(true);
  });
});
