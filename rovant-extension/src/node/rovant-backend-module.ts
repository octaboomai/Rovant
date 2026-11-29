import { ContainerModule } from '@theia/core/shared/inversify';
import { TaskContribution } from '@theia/task/lib/browser/task-contribution';
import { BackendApplicationContribution } from '@theia/core/lib/node/backend-application';
import { DebugAdapterContribution } from '@theia/debug/lib/common/debug-model';
import { RosBuildTaskProvider } from './ros-build-tasks';
import { RovantRestContribution } from './rovant-rest-contribution';
import { PythonDebugAdapterContribution } from './python-debug-adapter';
import { CppDebugAdapterContribution } from './cpp-debug-adapter';

export default new ContainerModule(bind => {
    // Feature 2: Python debugging — Theia ships no python debug adapter, so Run/F5
    // would otherwise produce no output. Backed by debugpy's DAP server.
    bind(DebugAdapterContribution).to(PythonDebugAdapterContribution).inSingletonScope();
    // C/C++ via lldb-dap. Probes for the debugger before launching.
    bind(DebugAdapterContribution).to(CppDebugAdapterContribution).inSingletonScope();

    // Feature 5: colcon / CMake build tasks
    bind(RosBuildTaskProvider).toSelf().inSingletonScope();
    bind(TaskContribution).toService(RosBuildTaskProvider);

    // Toolchain REST API + optional auth middleware
    bind(RovantRestContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(RovantRestContribution);
});
