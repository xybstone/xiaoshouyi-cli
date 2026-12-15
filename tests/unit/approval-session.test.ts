import { it, expect, vi, afterEach } from 'vitest';
import axios from 'axios';
import { queryApprovalWorkItems } from '../../src/services/approval.service.js';
vi.mock('../../src/auth/manager.js',()=>({getAuthManager:()=>({getStatus:()=>({tenantId:'test'})})}));
afterEach(()=>{vi.restoreAllMocks()});
it('rejects missing records instead of zero',async()=>{
 vi.spyOn(axios,'post').mockResolvedValue({data:{code:200,data:{}}});
 await expect(queryApprovalWorkItems(0,1,1,'test')).rejects.toThrow('缺少记录');
});
it('accepts explicit empty results',async()=>{
 vi.spyOn(axios,'post').mockResolvedValue({data:{code:200,data:{records:[]}}});
 expect((await queryApprovalWorkItems(0,1,1,'test')).result?.count).toBe(0);
});
